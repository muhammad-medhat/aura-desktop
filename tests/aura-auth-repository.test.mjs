import { staffPasswordMigration } from '../src/main/database/migrations/014-staff-password-change.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { createAuthRepository } from '../src/main/database/authRepository.ts'
import { rolesUsersMigration } from '../src/main/database/migrations/002-roles-users.ts'
import { defaultRolesMigration } from '../src/main/database/migrations/009-default-roles.ts'
import { hashPassword, verifyPassword } from '../src/main/services/passwordService.ts'

function fixture(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => { if (db.isOpen) db.close() })
  db.exec(rolesUsersMigration.sql)
  db.exec(staffPasswordMigration.sql)
  db.exec("INSERT INTO roles VALUES (7,'other','Other','آخر')")
  db.exec(defaultRolesMigration.sql)
  db.exec(`
    INSERT INTO users(role_id,username,display_name,password_hash)
    SELECT id,code || '.test','محمد','fixture' FROM roles
  `)
  const repo = createAuthRepository(db)
  const last = () => db.prepare("SELECT last_login_at FROM users WHERE username='admin.test'").get().last_login_at
  return { db, repo, last }
}

for (const role of ['admin','manager','cashier']) {
  test('active ' + role + ' by name and ID, without exposing credentials in user', t => {
    const {repo, db} = fixture(t)
    const record = repo.findActiveByUsername('  ' + role.toUpperCase() + '.TEST  ')
    assert.deepEqual(record.user, {id:record.user.id, username:role+'.test',displayName:'محمد',role})
    assert.deepEqual(repo.findActiveById(record.user.id), record)
    assert.equal(record.passwordHash,'fixture')
    assert.equal(repo.recordSuccessfulLogin(record),true)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users WHERE last_login_at IS NOT NULL').get().n,1)
  })
}

test('invalid input, SQL fragments, unsupported roles and missing accounts are rejected', t => {
  const { repo, last } = fixture(t)
  for (const name of [null,'','   ',123,'missing','other.test',"x' OR 1=1 --",'admin.test\0','a'.repeat(101),'\udfff'])
    assert.equal(repo.findActiveByUsername(name),null)
  for (const id of [0,-1,1.5,NaN,9999,'1',null,Number.MAX_SAFE_INTEGER+1])
    assert.equal(repo.findActiveById(id),null)
  assert.equal(last(),null)
})

test('disabled accounts are unavailable to both lookups', t => {
  const { db, repo } = fixture(t)
  const id = repo.findActiveByUsername('admin.test').user.id
  db.exec('UPDATE users SET is_active=0')
  assert.equal(repo.findActiveById(id),null)
  assert.equal(repo.findActiveByUsername('admin.test'),null)
})

for (const change of ['is_active=0', "password_hash='new'", "role_id=(SELECT id FROM roles WHERE code='manager')",
  "username='ADMIN.test'", "display_name='Edited'"]) {
  test('stale login rejected after ' + change, t => {
    const {db,repo} = fixture(t)
    const record = repo.findActiveByUsername('admin.test')
    db.exec("UPDATE users SET " + change + " WHERE username='admin.test'")
    assert.equal(repo.recordSuccessfulLogin(record),false)
    assert.equal(db.prepare('SELECT COUNT(last_login_at) AS n FROM users').get().n,0)
  })
}

test('deleted account cannot complete login', t => {
  const {db,repo} = fixture(t)
  const record = repo.findActiveByUsername('cashier.test')
  db.exec('DELETE FROM users')
  assert.equal(repo.recordSuccessfulLogin(record),false)
})

test('real password verification followed by a conditional UTC timestamp update', async t => {
  const {db,repo,last} = fixture(t)
  const password = ' test only تجربة 1234 '
  db.prepare("UPDATE users SET password_hash=? WHERE username='admin.test'").run(await hashPassword(password))
  const record = repo.findActiveByUsername('admin.test')
  assert.equal(await verifyPassword('wrong',record.passwordHash),false)
  assert.equal(last(),null)
  assert.equal(await verifyPassword(password,record.passwordHash),true)
  assert.equal(repo.recordSuccessfulLogin(record),true)
  assert.match(last(),/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/)
})

test('database failures propagate', t => {
  const { db, repo } = fixture(t)
  db.close()
  assert.throws(() => repo.findActiveByUsername('admin.test'))
})
