import { securityAuditMigration } from '../src/main/database/migrations/015-security-audit.ts'
import { staffPasswordMigration } from '../src/main/database/migrations/014-staff-password-change.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { rolesUsersMigration } from '../src/main/database/migrations/002-roles-users.ts'
import { defaultRolesMigration } from '../src/main/database/migrations/009-default-roles.ts'
import { createAuthService } from '../src/main/services/authService.ts'
import { hashPassword } from '../src/main/services/passwordService.ts'
import { createPolicy } from '../src/main/editionPolicy.ts'
import { createPermissionService } from '../src/main/services/permissionService.ts'

const basic = ['dashboard.basic','products.lookup','sales.create','invoices.own',
  'invoices.print','customers.lookup','language.change','theme.change']
const management = ['dashboard.full','products.manage','products.cost','categories.manage',
  'units.manage','variants.manage','barcodes.manage','inventory.view','inventory.adjust',
  'inventory.lowStock','sales.discount','sales.return','sales.refund','invoices.all','customers.manage','reports.view']
const owner = ['settings.manage','users.manage','backup.manage']
const pro = ['sales.credit','suppliers.manage','suppliers.balances','purchases.manage',
  'purchases.return','purchases.refund',
  'expenses.manage','expenses.financial','expenses.void','reports.advanced']
const all = [...basic,...management,...owner,...pro,'permissions.manage','audit.view']

function fixture(role, edition, packaged=false) {
  const user = {id:7,username:'person',role,displayName:'Test User'}
  const auth = {getStateForAuthorization:()=>({status:'authenticated',user})}
  return createPermissionService(auth,createPolicy(packaged,edition))
}

for (const role of ['admin','manager','cashier']) {
  for (const edition of ['standard','pro']) {
    test(role+' / '+edition+' checks all actions and checkout',()=>{
      const service=fixture(role,edition)
      const expected=[...basic]
      if(role!=='cashier') expected.push(...management)
      if(role==='admin') expected.push(...owner)
      if(edition==='pro' && role!=='cashier') expected.push(...pro)
      if(edition==='pro' && role==='admin') expected.push('permissions.manage','audit.view')
      assert.deepEqual([...service.list()].sort(),expected.sort())
      for(const key of all) {
        assert.equal(service.can(key),expected.includes(key),key)
        if(expected.includes(key)) assert.equal(service.requirePermission(key).id,7)
        else assert.throws(()=>service.requirePermission(key),/FORBIDDEN/)
      }
      assert.equal(service.requireCheckout(0,null).id,7)
      assert.throws(()=>service.requireCheckout(-1,null),/INVALID_BALANCE/)
      if(expected.includes('sales.credit')){
        assert.equal(service.requireCheckout(20,9).id,7)
        assert.throws(()=>service.requireCheckout(20,null),/CUSTOMER_REQUIRED/)
      } else assert.throws(()=>service.requireCheckout(20,9),/FORBIDDEN/)
      assert.equal(service.requireInvoice(7,true).id,7)
      assert.throws(()=>service.requireInvoice(0),/FORBIDDEN/)
      if(role==='cashier'){
        assert.throws(()=>service.requireInvoice(8),/FORBIDDEN/)
        assert.throws(()=>service.requireInvoice(8,true),/FORBIDDEN/)
      } else assert.equal(service.requireInvoice(8,true).id,7)
    })
  }
}

test('packaged app ignores Pro preview',()=>{
  assert.equal(fixture('admin','pro',true).can('expenses.manage'),false)
})

test('unknown roles and unexpected permission keys grant nothing',()=>{
  assert.deepEqual(fixture('owner','pro').list(),[])
  const service=fixture('admin','pro')
  for(const key of ['constructor','__proto__','toString','unknown',null,{},['users.manage']]){
    assert.equal(service.can(key),false)
    assert.throws(()=>service.requirePermission(key),/FORBIDDEN/)
  }
})

test('renderer cannot change the main permission list',()=>{
  const service=fixture('cashier','standard')
  const result=service.list()
  assert.throws(()=>result.push('users.manage'),TypeError)
  structuredClone(result).push('users.manage')
  assert.equal(service.can('users.manage'),false)
})

test('denied operation never reaches the write',()=>{
  const service=fixture('manager','pro')
  let writes=0
  assert.throws(()=>{service.requirePermission('backup.manage');writes++},/FORBIDDEN/)
  assert.equal(writes,0)
})

test('real SQLite login, lock, unlock, changed role, logout and disabled account', async t=>{
  const db=new DatabaseSync(':memory:')
  db.exec(rolesUsersMigration.sql)
  db.exec(staffPasswordMigration.sql)
  db.exec(securityAuditMigration.sql)
  db.exec(defaultRolesMigration.sql)
  const password='test only password مثال'
  db.prepare("INSERT INTO users(role_id,username,display_name,password_hash) SELECT id,'user','محمد',? FROM roles WHERE code='admin'").run(await hashPassword(password))
  const auth=createAuthService(db)
  t.after(()=>{auth.dispose();db.close()})
  const service=createPermissionService(auth,createPolicy(false,'pro'))
  const login=async()=>assert.equal((await auth.login({username:'user',password})).ok,true)
  assert.deepEqual(service.list(),[])
  assert.throws(()=>service.requireCheckout(0,null),/FORBIDDEN/)
  await login()
  assert.equal(service.can('users.manage'),true)
  await auth.lock()
  assert.deepEqual(service.list(),[])
  assert.throws(()=>service.requireInvoice(1,true),/FORBIDDEN/)
  assert.equal((await auth.unlock(password)).ok,true)
  assert.equal(service.can('expenses.manage'),true)
  db.exec("UPDATE users SET role_id=(SELECT id FROM roles WHERE code='cashier')")
  assert.equal(service.can('sales.create'),false)
  await login()
  assert.equal(service.can('sales.create'),true)
  assert.equal(service.can('users.manage'),false)
  await auth.logout()
  assert.equal(service.can('sales.create'),false)
  await login()
  db.exec('UPDATE users SET is_active=0')
  assert.deepEqual(service.list(),[])
})

test('database errors stop authorization',()=>{
  const service=createPermissionService({getStateForAuthorization(){throw Error('unavailable')}},createPolicy(false))
  assert.throws(()=>service.requirePermission('sales.create'),/unavailable/)
})
