import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { runMigrations } from '../src/main/database/migrate.ts'
import { createAuthService } from '../src/main/services/authService.ts'
import { hashPassword } from '../src/main/services/passwordService.ts'
import { createPermissionService } from '../src/main/services/permissionService.ts'
import { createPolicy } from '../src/main/editionPolicy.ts'
import { createCustomerService } from '../src/main/services/customerService.ts'

const password = 'fixture-only customer password'
const hash = await hashPassword(password)
function ok(result) {
  assert.equal(result.ok, true, JSON.stringify(result))
  return result.data
}
function error(result, code = 'FORBIDDEN') {
  assert.deepEqual(result, { ok: false, code })
}
function fixture(t, edition = 'standard') {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON')
  runMigrations(db)
  db.prepare(`INSERT INTO users(role_id, username, display_name, password_hash)
    SELECT id, code, code, ? FROM roles`).run(hash)
  const auth = createAuthService(db)
  const policy = createPolicy(edition === 'standard', edition)
  assert.equal(policy.info.edition, edition)
  const permissions = createPermissionService(auth, policy)
  const service = createCustomerService(db, permissions)
  const login = async username => {
    const result = await auth.login({ username, password })
    assert.equal(result.ok, true)
    return result.state
  }
  t.after(() => { auth.dispose(); if (db.isOpen) db.close() })
  return { db, service, auth, policy, permissions, login }
}

const values = { name:'  أحمد Ali  ', phone:'٠١٢ ٣٤٥٦-٧٨٩٠', address:'Private address', notes:'Private notes' }
const draft = { mode:'create', values }
const edit = expected => ({ mode:'edit', expected, values:{ ...values, name:'Ahmed' } })
const status = expected => ({ expected, active:!expected.active })
const history = { customerId:1 }
const search = { search:'Ali' }
const rows = db => db.prepare('SELECT * FROM customers ORDER BY id').all()

function denyManagement(s,expected={active:true}) {
  error(s.listCustomers())
  error(s.getCustomer(1))
  error(s.getCustomerBalance(1))
  error(s.getCustomerInvoices(history))
  error(s.saveCustomer(draft))
  error(s.saveCustomer(edit(expected)))
  error(s.setCustomerActive(status(expected)))
  error(s.saveCustomer(null))
}
function denyAll(s) {
  denyManagement(s)
  error(s.lookupCustomers(search))
}

for (const edition of ['standard','pro']) {
  for (const role of ['manager','admin']) test(edition+' '+role+' complete customer lifecycle',async t=>{
    const {login,service:s}=fixture(t,edition)
    await login(role)
    const first=ok(s.saveCustomer(draft))
    assert.equal(first.phone,'01234567890')
    assert.equal(first.name,'أحمد Ali')
    error(s.saveCustomer({...draft,values:{...values,phone:'01234567890'}}),'DUPLICATE_PHONE')
    assert.deepEqual(ok(s.listCustomers({search:'أحمد'})).items,[first])
    assert.deepEqual(ok(s.getCustomer(first.id)),first)
    const changed=ok(s.saveCustomer(edit(first)))
    assert.equal(changed.name,'Ahmed')
    error(s.saveCustomer(edit(first)),'STALE_RECORD')
    error(s.setCustomerActive(status(first)),'STALE_RECORD')
    const archived=ok(s.setCustomerActive(status(changed)))
    assert.equal(archived.active,false)
    assert.deepEqual(ok(s.lookupCustomers({search:'Ahmed'})).items,[])
    error(s.saveCustomer(edit(archived)),'INACTIVE')
    assert.deepEqual(ok(s.getCustomerBalance(first.id)),{customerId:first.id,owedMinor:0,refundDueMinor:0,balanceMinor:0})
    assert.deepEqual(ok(s.getCustomerInvoices(history)),{items:[],more:false})
    assert.deepEqual(ok(s.setCustomerActive(status(archived))),changed)
  })

  test(edition+' cashier sees active checkout matches only',async t=>{
    const {db,login,auth,service:s}=fixture(t,edition)
    await login('admin')
    const first=ok(s.saveCustomer(draft))
    const second=ok(s.saveCustomer({...draft,values:{...values,phone:null}}))
    ok(s.setCustomerActive(status(second)))
    await auth.logout()
    await login('cashier')
    const before=rows(db)
    denyManagement(s,first)
    const expected=[{id:first.id,name:first.name,phoneLast4:'7890'}]
    for(const query of ['Ali','٧٨٩٠','01234567890']) {
      assert.deepEqual(ok(s.lookupCustomers({search:query})).items,expected)
    }
    assert.deepEqual(ok(s.lookupCustomers({search:'01234'})).items,[])
    error(s.lookupCustomers({...search,active:false}),'INVALID_INPUT')
    error(s.lookupCustomers({search:' '}),'INVALID_INPUT')
    assert.deepEqual(rows(db),before)
  })
}

test('signed out, locked, unlocked, logged out and password-change-required sessions',async t=>{
  const {db,login,auth,service:s}=fixture(t)
  denyAll(s)
  await login('admin')
  await auth.lock()
  denyAll(s)
  assert.equal((await auth.unlock(password)).ok,true)
  ok(s.listCustomers())
  await auth.logout()
  denyAll(s)
  db.exec("UPDATE users SET must_change_password=1 WHERE username='manager'")
  assert.equal((await login('manager')).mustChangePassword,true)
  denyAll(s)
  assert.deepEqual(rows(db),[])
})

test('invalid business inputs and caller-supplied authority cannot change a profile',async t=>{
  const {db,login,service:s}=fixture(t)
  await login('manager')
  assert.ok(Object.isFrozen(s))
  const first=ok(s.saveCustomer(draft))
  const before=rows(db)
  for (const key of ['actorId','userId','role','edition','reauthorize','balanceMinor']) {
    error(s.saveCustomer({...draft,[key]:1}),'INVALID_INPUT')
    error(s.saveCustomer({...draft,values:{...values,[key]:1}}),'INVALID_INPUT')
    error(s.setCustomerActive({...status(first),[key]:1}),'INVALID_INPUT')
  }
  error(s.saveCustomer(draft,{actorId:1}),'INVALID_INPUT')
  error(s.setCustomerActive(status(first),true),'INVALID_INPUT')
  error(s.saveCustomer({...draft,values:{...values,phone:'invalid'}}),'INVALID_PHONE')
  error(s.saveCustomer({...draft,values:{...values,name:'\u200b'}}),'INVALID_INPUT')
  let accessed=false
  error(s.saveCustomer({...draft,get values(){accessed=true}}),'INVALID_INPUT')
  assert.equal(accessed,false)
  assert.deepEqual(rows(db),before)
})

test('live account downgrade removes management rights on the same instance',async t=>{
  const {db,login,service:s}=fixture(t)
  await login('manager')
  const first=ok(s.saveCustomer(draft))
  const before=rows(db)
  db.exec("UPDATE users SET role_id=(SELECT id FROM roles WHERE code='cashier') WHERE username='manager'")
  denyManagement(s,first)
  assert.deepEqual(rows(db),before)
})

test('disabled edition features block only the corresponding operations',async t=>{
  const {db,auth,policy,login}=fixture(t,'pro')
  await login('admin')
  const features={...policy.info.features}
  const p=createPermissionService(auth,{...policy,info:{...policy.info,features}})
  const s=createCustomerService(db,p)
  features.customers=false
  denyAll(s)
  features.customers=true
  features.sales=false
  error(s.lookupCustomers(search))
  const first=ok(s.saveCustomer(draft))
  features.invoices=false
  error(s.getCustomerBalance(first.id))
  error(s.getCustomerInvoices(history))
  assert.deepEqual(ok(s.getCustomer(first.id)),first)
  features.invoices=true
  ok(s.getCustomerBalance(first.id))
})

test('lock during registration preserves the audit event and prevents insertion',async t=>{
  const {db,auth,login,permissions}=fixture(t)
  await login('manager')
  const s=createCustomerService(db,{requirePermission(key){
    if(db.isTransaction) auth.systemLock()
    return permissions.requirePermission(key)
  }})
  error(s.saveCustomer(draft))
  assert.equal(db.isTransaction,false)
  assert.deepEqual(rows(db),[])
  assert.equal(db.prepare("SELECT count(*) n FROM security_audit WHERE action='lockSystem'").get().n,1)
})

test('same-ID replacement session invalidates all three pending writes',async t=>{
  const {db,login,service,permissions}=fixture(t)
  await login('admin')
  const first=ok(service.saveCustomer(draft))
  const before=rows(db)
  let lockedChecks=0
  const s=createCustomerService(db,{requirePermission(key){
    const user=permissions.requirePermission(key)
    if (!db.isTransaction) return user
    lockedChecks++
    return {...user}
  }})
  error(s.saveCustomer({...draft,values:{...values,phone:null}}))
  error(s.saveCustomer(edit(first)))
  error(s.setCustomerActive(status(first)))
  assert.equal(lockedChecks,3)
  assert.deepEqual(rows(db),before)
  assert.equal(db.isTransaction,false)
})

test('loss of invoice access before read delivery suppresses financial results',async t=>{
  const {db,login,service,permissions}=fixture(t)
  await login('admin')
  ok(service.saveCustomer(draft))
  for (const operation of ['getCustomerBalance','getCustomerInvoices']) {
    let checks=0
    const s=createCustomerService(db,{requirePermission(key){
      if(key==='invoices.all' && ++checks===2) throw Error('private')
      return permissions.requirePermission(key)
    }})
    error(s[operation](operation==='getCustomerBalance'?1:history))
    assert.equal(checks,2)
  }
})
