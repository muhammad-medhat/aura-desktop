import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { rolesUsersMigration } from '../src/main/database/migrations/002-roles-users.ts'
import { defaultRolesMigration } from '../src/main/database/migrations/009-default-roles.ts'
import { createAdminRepository } from '../src/main/database/adminRepository.ts'
import * as passwords from '../src/main/services/passwordService.ts'

const input = { username: ' Owner ', displayName: ' محمد ', password: ' Test only تجربة 123 ' }
function fixture(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL) STRICT')
  db.exec(rolesUsersMigration.sql)
  db.exec("INSERT INTO roles VALUES (7,'other','Other','آخر')")
  db.exec(defaultRolesMigration.sql)
  return { db, repo: createAdminRepository(db, passwords) }
}

test('stores a verified hash and returns only the active administrator profile', async t => {
  const {db,repo} = fixture(t)
  assert.equal(repo.canInitialize(),true)
  const profile = await repo.createFirstAdmin(input)
  assert.deepEqual(profile,{id:1,username:'Owner',displayName:'محمد'})
  assert.deepEqual(repo.findActiveByUsername('OWNER'),profile)
  const hash = db.prepare('SELECT password_hash FROM users').get().password_hash
  assert.notEqual(hash,input.password)
  assert.equal(await passwords.verifyPassword(input.password,hash),true)
  assert.equal(await passwords.verifyPassword('wrong',hash),false)
  db.exec('UPDATE users SET is_active=0')
  assert.equal(repo.findActiveByUsername('owner'),null)
  await assert.rejects(repo.createFirstAdmin(input), /SETUP_ALREADY_COMPLETED/)
  db.exec('DELETE FROM users')
  assert.equal(repo.canInitialize(),false)
})

test('two simultaneous requests create exactly one administrator', async t => {
  const {db,repo} = fixture(t)
  const results = await Promise.allSettled([repo.createFirstAdmin(input),
    repo.createFirstAdmin({...input,username:'another'})])
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1)
  assert.match(results.find(r=>r.status==='rejected').reason.message,/SETUP_ALREADY_COMPLETED/)
  assert.equal(db.prepare('SELECT count(*) AS n FROM users').get().n,1)
})

test('existing cashier blocks setup and cannot be retrieved as admin',async t=>{
  const {db,repo}=fixture(t)
  db.exec("INSERT INTO users(role_id,username,display_name,password_hash) SELECT id,'worker','Employee','fixture' FROM roles WHERE code='cashier'")
  assert.equal(repo.findActiveByUsername('worker'),null)
  await assert.rejects(repo.createFirstAdmin(input),/SETUP_ALREADY_COMPLETED/)
})

test('invalid names and short or blank passwords do not create users',async t=>{
  const {repo}=fixture(t)
  for(const change of [{username:' '},{displayName:''},{password:'short'},{password:' '.repeat(20)}]){
    await assert.rejects(repo.createFirstAdmin({...input,...change}),/INVALID_/)
  }
  assert.equal(repo.canInitialize(),true)
})

test('missing administrator role leaves setup available',async t=>{
  const {db,repo}=fixture(t)
  db.exec("DELETE FROM roles WHERE code='admin'")
  await assert.rejects(repo.createFirstAdmin(input),/ADMIN_ROLE_MISSING/)
  assert.equal(repo.canInitialize(),true)
})

test('a failed setup marker rolls back the user insert',async t=>{
  const {db,repo}=fixture(t)
  db.exec("CREATE TRIGGER fail BEFORE INSERT ON settings BEGIN SELECT RAISE(ABORT,'test failure'); END")
  await assert.rejects(repo.createFirstAdmin(input),/test failure/)
  assert.equal(repo.canInitialize(),true)
  assert.equal(db.isTransaction,false)
})
