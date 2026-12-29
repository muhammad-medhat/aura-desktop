import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { rolesUsersMigration } from '../src/main/database/migrations/002-roles-users.ts'
import { defaultRolesMigration } from '../src/main/database/migrations/009-default-roles.ts'
import { createAdminRepository } from '../src/main/database/adminRepository.ts'
import * as passwords from '../src/main/services/passwordService.ts'
import { createFirstRunService } from '../src/main/services/firstRunService.ts'
import { allowedPage, createSetupHandlers } from '../src/main/setupHandlers.ts'

const data = { username:'owner', displayName:'محمد', password:'Test fixture password 123',
  storeNameAr:'متجر', currency:'EGP' }

function fixture(t) {
  const db = new DatabaseSync(':memory:')
  t.after(()=>db.close())
  db.exec("CREATE TABLE settings(key TEXT PRIMARY KEY NOT NULL,value TEXT NOT NULL) STRICT; INSERT INTO settings VALUES('store.name_ar','Original')")
  db.exec(rolesUsersMigration.sql)
  db.exec(defaultRolesMigration.sql)
  const admins = createAdminRepository(db,passwords)
  const startup = createFirstRunService(db,admins)
  return { db, ...createSetupHandlers(event=>event==='main',startup.getStartupState,admins) }
}

test('only the expected page is accepted, including hash navigation',()=>{
  const url='file:///C:/Aura/index.html'
  assert(allowedPage(url+'#/setup',url))
  assert(!allowedPage('file:///C:/other/index.html',url))
  assert(!allowedPage('http://localhost:51730','http://localhost:5173'))
  assert(!allowedPage('invalid',url))
})
test('untrusted requests cannot read state or submit setup',async t=>{
  const h=fixture(t)
  assert.equal(h.getStartupState('other').code,'FORBIDDEN')
  assert.equal((await h.completeSetup('other',data)).code,'FORBIDDEN')
})
test('rejects invalid data and additional fields',async t=>{
  const h=fixture(t)
  for(const change of [{currency:'BAD'},{password:'short'},{storeNameAr:' '},{role:'admin'},{phone:3}]){
    assert.equal((await h.completeSetup('main',{...data,...change})).code,'INVALID_INPUT')
  }
  assert.equal(h.getStartupState('main').state.screen,'setup')
})
test('single submission saves store and admin, returns no credentials, then closes setup',async t=>{
  const h=fixture(t)
  const first=h.completeSetup('main',data)
  assert.equal((await h.completeSetup('main',data)).code,'BUSY')
  assert.deepEqual(await first,{ok:true,state:{screen:'login'}})
  assert.equal(h.db.prepare("SELECT value FROM settings WHERE key='store.name_ar'").get().value,data.storeNameAr)
  assert.equal(h.getStartupState('main').state.screen,'login')
  assert.equal((await h.completeSetup('main',data)).code,'SETUP_CLOSED')
})
test('failed save rolls back everything and hides database details',async t=>{
  const h=fixture(t)
  h.db.exec("CREATE TRIGGER fail BEFORE INSERT ON settings WHEN NEW.key='setup.admin_created' BEGIN SELECT RAISE(ABORT,'private database error'); END")
  assert.deepEqual(await h.completeSetup('main',data),{ok:false,code:'SETUP_FAILED'})
  assert.equal(h.db.prepare('SELECT count(*) n FROM users').get().n,0)
  assert.equal(h.db.prepare('SELECT count(*) n FROM settings').get().n,1)
  assert.equal(h.db.prepare('SELECT value FROM settings').get().value,'Original')
})
test('database errors do not grant setup',async t=>{
  const h=fixture(t)
  h.db.exec('DROP TABLE settings')
  assert.deepEqual(h.getStartupState('main'),{ok:false,code:'SETUP_FAILED'})
})

test('setup cannot commit if the original page closes during hashing',async t=>{
  const {db}=fixture(t)
  let live=true
  const repo=createAdminRepository(db,passwords)
  const h=createSetupHandlers(()=>live,()=>({screen:'setup'}),repo)
  const pending=h.completeSetup('main',data)
  live=false
  assert.deepEqual(await pending,{ok:false,code:'FORBIDDEN'})
  assert.equal(db.prepare('SELECT count(*) AS n FROM users').get().n,0)
  assert.equal(db.prepare('SELECT value FROM settings').get().value,'Original')
  assert.equal(repo.canInitialize(),true)
})
