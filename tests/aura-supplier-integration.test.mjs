import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { Worker } from 'node:worker_threads'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runMigrations, CURRENT_SCHEMA_VERSION } from '../src/main/database/migrate.ts'
import { createPolicy } from '../src/main/editionPolicy.ts'
import { createAuthService } from '../src/main/services/authService.ts'
import { hashPassword } from '../src/main/services/passwordService.ts'
import { createPermissionService } from '../src/main/services/permissionService.ts'
import { createSupplierService } from '../src/main/services/supplierService.ts'
const password = randomUUID()
const hash = await hashPassword(password)
function ok(reply) {
  assert.equal(reply.ok, true, JSON.stringify(reply))
  return reply.data
}
function fails(reply, code) {
  assert.deepEqual(reply, { ok:false, code })
}
function integrity(db) {
  assert.equal(db.isTransaction, false)
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, CURRENT_SCHEMA_VERSION)
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  assert.deepEqual(db.prepare('PRAGMA integrity_check').all().map(r => r.integrity_check), ['ok'])
}

async function shop(t, edition = 'pro') {
  const root = mkdtempSync(join(tmpdir(), 'aura-supplier-'))
  const file = join(root, 'shop.db')
  const connections = []
  const sessions = []
  t.after(() => {
    for (const auth of sessions) auth.dispose()
    for (const db of connections) if (db.isOpen) db.close()
    rmSync(root, { recursive:true, force:true, maxRetries:8, retryDelay:100 })
  })
  function open(path = file) {
    const db = new DatabaseSync(path)
    connections.push(db)
    db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000')
    assert.equal(db.prepare('PRAGMA journal_mode=WAL').get().journal_mode, 'wal')
    return db
  }
  const db = open()
  runMigrations(db)
  db.prepare(`INSERT INTO users(role_id,username,display_name,password_hash)
    SELECT id,code,code,? FROM roles WHERE code IN ('admin','manager','cashier')`).run(hash)
  db.exec(`INSERT INTO products(id,name_en) VALUES(1,'Ring');
    INSERT INTO product_variants(id,product_id,unit_id,sku,cost_minor,price_minor)
    SELECT 1,1,id,'R',500,1250 FROM units WHERE code='pcs'`)
  const auth = createAuthService(db)
  sessions.push(auth)
  const state = await auth.login({ username:'admin', password })
  assert.equal(state.ok, true)
  const policy = createPolicy(edition === 'standard', edition)
  assert.equal(policy.info.edition, edition)
  const svc = createSupplierService(db, createPermissionService(auth, policy))
  return { policy, file, open, db, auth, svc, userId:state.state.user.id }
}

// All workers must authorize against the same committed state before release.
// Do not depend on scheduler timing, sleeps or a particular winner.
async function compete(file, method, inputs, beforeRelease = () => {}) {
  const gate = new Int32Array(new SharedArrayBuffer(4))
  const workers = []
  try {
    const jobs = inputs.map((input, index) => {
      const username = index === 0 ? 'manager' : 'admin'
      const worker = new Worker(new URL('./supplier-worker.mjs', import.meta.url), {
        workerData:{ file, username, password, gate, method, input }
      })
      workers.push(worker)
      let ready, fail, authorized = false
      const started = new Promise((resolve, reject) => { ready = resolve; fail = reject })
      const finished = new Promise((resolve, reject) => {
        let reply
        const stop = error => { fail(error); reject(error) }
        worker.on('message', msg => {
          if (msg === 'ready') {
            authorized = true
            ready()
          } else reply = msg
        })
        worker.on('error', stop)
        worker.on('exit', code => {
          if (code !== 0 || !reply) stop(Error('Worker stopped without a result, exit ' + code))
          else if (!authorized) stop(Error('Worker stopped before authorization'))
          else resolve(reply)
        })
      })
      return { started, finished }
    })
    const start = Promise.all(jobs.map(j => j.started)).then(() => {
      beforeRelease()
      Atomics.store(gate, 0, 1)
      Atomics.notify(gate, 0)
    })
    const [, results] = await Promise.all([start, Promise.all(jobs.map(j => j.finished))])
    return results.map(({ result, checks }) => {
      assert.ok(checks.includes(false))
      if (result.code !== 'FORBIDDEN') assert.ok(checks.includes(true))
      return result
    })
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()))
  }
}

const draft = (name,phone=null) => ({
  mode:'create', values:{name,phone,address:'Private address',notes:'Confidential'}
})
const edit = (expected,name,phone=expected.phone) => ({
  ...draft(name,phone), mode:'edit',expected
})
const profiles = db => db.prepare('SELECT * FROM suppliers ORDER BY id').all()
function winner(results,code) {
  assert.equal(results.filter(r=>r.ok).length,1)
  fails(results.find(r=>!r.ok),code)
  return results.find(r=>r.ok).data
}

test('simultaneous local registrations reserve one normalized phone, including after archive',async t=>{
  const {svc,file,db}=await shop(t)
  const requests=[draft('First','٠١٢ ٣٤٥٦-٧٨٩٠'),draft('Second','01234567890')]
  const supplier=winner(await compete(file,'saveSupplier',requests),'DUPLICATE_PHONE')
  assert.equal(supplier.phone,'01234567890')
  assert.equal(profiles(db).length,1)
  assert.deepEqual(ok(svc.getSupplier(supplier.id)),supplier)
  ok(svc.setSupplierActive({expected:supplier,active:false}))
  fails(svc.saveSupplier(draft('Third','۰۱۲۳۴۵۶۷۸۹۰')),'DUPLICATE_PHONE')
  integrity(db)
})

test('two registrations without phones both commit even with identical names',async t=>{
  const {file,db}=await shop(t)
  const results=await compete(file,'saveSupplier',[draft('Same'),draft('Same','  ')])
  const saved=results.map(ok)
  assert.notEqual(saved[0].id,saved[1].id)
  assert.deepEqual(profiles(db).map(c=>c.phone),[null,null])
  integrity(db)
})

test('competing edits of one snapshot commit exactly one complete draft',async t=>{
  const {file,db,svc}=await shop(t)
  const original=ok(svc.saveSupplier(draft('Original')))
  const changes=[edit(original,'Alice','1234567'),edit(original,'Bob','7654321')]
  const results=await compete(file,'saveSupplier',changes)
  const saved=winner(results,'STALE_RECORD')
  assert.deepEqual(saved,{...original,...changes[results.findIndex(r=>r.ok)].values})
  assert.deepEqual(ok(svc.getSupplier(original.id)),saved)
  integrity(db)
})

test('concurrent profiles cannot claim the same international number',async t=>{
  const {file,db,svc}=await shop(t)
  const originals=['Alice','Bob'].map(name=>ok(svc.saveSupplier(draft(name))))
  const requests=[edit(originals[0],'First','+20 1234567890'),edit(originals[1],'Second','۰۰۲۰۱۲۳۴۵۶۷۸۹۰')]
  const results=await compete(file,'saveSupplier',requests)
  assert.equal(winner(results,'DUPLICATE_PHONE').phone,'+201234567890')
  const loser=originals[results.findIndex(r=>!r.ok)]
  assert.deepEqual(ok(svc.getSupplier(loser.id)),loser)
  integrity(db)
})

test('role revoked by another connection after authorization blocks the pending update',async t=>{
  const {file,db,svc}=await shop(t)
  const c=ok(svc.saveSupplier(draft('Original')))
  const [result]=await compete(file,'saveSupplier',[edit(c,'Changed')],()=>{
    db.exec("UPDATE users SET role_id=(SELECT id FROM roles WHERE code='cashier') WHERE username='manager'")
  })
  fails(result,'FORBIDDEN')
  assert.deepEqual(ok(svc.getSupplier(c.id)),c)
  integrity(db)
})

test('late failures roll back registration, editing, archival and reactivation',async t=>{
  const {db,svc,open}=await shop(t)
  const reader=open()
  function reject(event,run) {
    const before=profiles(reader)
    db.exec(`CREATE TEMP TRIGGER fail_write AFTER ${event} ON suppliers
      BEGIN SELECT RAISE(FAIL,'private SQLite error'); END`)
    fails(run(),'FAILED')
    db.exec('DROP TRIGGER fail_write')
    assert.equal(db.isTransaction,false)
    reader.exec('BEGIN IMMEDIATE; ROLLBACK')
    assert.deepEqual(profiles(reader),before)
    integrity(db)
  }
  const request=draft('Original','01234567890')
  reject('INSERT',()=>svc.saveSupplier(request))
  const supplier=ok(svc.saveSupplier(request))
  reject('UPDATE OF name',()=>svc.saveSupplier(edit(supplier,'Changed','1234567')))
  const archive=()=>svc.setSupplierActive({expected:supplier,active:false})
  reject('UPDATE OF is_active',archive)
  const archived=ok(archive())
  const activate=()=>svc.setSupplierActive({expected:archived,active:true})
  reject('UPDATE OF is_active',activate)
  assert.deepEqual(ok(activate()),supplier)
})

// Purchases are still posted via SQL fixtures. Use real ledger constraints,
// purchase snapshots and payment triggers, with the signed-in employee ID.
function ledger(db,userId) {
  function write(run) {
    db.exec('BEGIN IMMEDIATE')
    try { const value=run(); db.exec('COMMIT'); return value }
    finally { if(db.isTransaction) db.exec('ROLLBACK') }
  }
  const move=db.prepare('INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled) VALUES(1,?,?,?)')
  function purchase(id,no) {
    return write(()=>{
      const key=db.prepare(`INSERT INTO purchases(invoice_no,supplier_id,supplier_name,supplier_invoice_no,user_id)
        SELECT ?,id,name,?,? FROM suppliers WHERE id=?`).run(no,'EXT-'+no,userId,id).lastInsertRowid
      const movement=move.run(userId,'purchase',2).lastInsertRowid
      const item=db.prepare(`INSERT INTO purchase_items(purchase_id,variant_id,movement_id,sku,item_name,unit_code,
        quantity_scaled,unit_cost_minor,gross_minor,discount_minor) VALUES(?,1,?,'R','Ring','pcs',2,500,1000,100)`)
        .run(key,movement).lastInsertRowid
      return {key,item}
    })
  }
  function pay(p,amount,direction='payment') {
    db.prepare(`INSERT INTO supplier_payments(purchase_id,user_id,direction,method,amount_minor)
      VALUES(?,?,?,'cash',?)`).run(p.key,userId,direction,amount)
  }
  function sendBack(p) {
    write(()=>{
      const movement=move.run(userId,'supplier_return',-1).lastInsertRowid
      db.prepare(`INSERT INTO purchase_items(purchase_id,variant_id,movement_id,original_item_id,sku,item_name,unit_code,
        quantity_scaled,unit_cost_minor,gross_minor,discount_minor) VALUES(?,1,?,?,'R','Ring','pcs',1,500,500,50)`)
        .run(p.key,movement,p.item)
    })
  }
  return {purchase,pay,sendBack}
}
const history=db=>['purchases','purchase_items','supplier_payments','stock_movements']
  .map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY id').all())

test('purchase committed after authorization prevents concurrent deactivation',async t=>{
  const {file,db,svc,userId}=await shop(t)
  const s=ok(svc.saveSupplier(draft('Shop')))
  const [reply]=await compete(file,'setSupplierActive',[{expected:s,active:false}],()=>{
    ledger(db,userId).purchase(s.id,'P1')
  })
  fails(reply,'UNSETTLED_INVOICES')
  assert.deepEqual(ok(svc.getSupplier(s.id)),s)
  assert.equal(ok(svc.getSupplierBalance(s.id)).owedMinor,900)
  integrity(db)
})

test('failed COMMIT rolls back the profile, releases the lock and permits a clean retry',async t=>{
  const {db,svc,open}=await shop(t)
  const other=open()
  const s=ok(svc.saveSupplier(draft('Old','01011112222')))
  db.exec(`CREATE TABLE test_deferred(id INTEGER REFERENCES suppliers(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TEMP TRIGGER defer_failure AFTER UPDATE ON suppliers
    BEGIN INSERT INTO test_deferred VALUES(-42); END`)
  const change=edit(s,'New','01011113333')
  fails(svc.saveSupplier(change),'FAILED')
  assert.equal(db.isTransaction,false)
  other.exec('BEGIN IMMEDIATE; ROLLBACK')
  assert.deepEqual(other.prepare('SELECT * FROM test_deferred').all(),[])
  assert.deepEqual(ok(svc.getSupplier(s.id)),s)
  db.exec('DROP TRIGGER defer_failure; DROP TABLE test_deferred')
  assert.equal(ok(svc.saveSupplier(change)).name,'New')
  integrity(other)
})

test('offsetting debt and refund, split settlement, cursor and immutable history survive reopening',async t=>{
  const {db,svc,open,auth,userId,policy}=await shop(t)
  const {purchase,pay,sendBack}=ledger(db,userId)
  const s=ok(svc.saveSupplier(draft('Original','01011112222')))
  const other=ok(svc.saveSupplier(draft('Other')))
  const a=purchase(s.id,'A')
  purchase(other.id,'B')
  const c=purchase(s.id,'C')
  pay(a,300); pay(a,600); sendBack(a); pay(c,450)
  const balance=()=>ok(svc.getSupplierBalance(s.id))
  assert.deepEqual(balance(),{supplierId:s.id,owedMinor:450,refundDueMinor:450,balanceMinor:0})
  const block=()=>fails(svc.setSupplierActive({expected:s,active:false}),'UNSETTLED_INVOICES')
  block()
  pay(c,450)
  assert.equal(balance().balanceMinor,-450)
  pay(a,449,'refund')
  block()
  assert.throws(()=>pay(a,2,'refund'))
  assert.equal(balance().refundDueMinor,1)
  pay(a,1,'refund')
  const first=ok(svc.getSupplierPurchases({supplierId:s.id,limit:1}))
  assert.equal(first.more,true)
  assert.equal(first.items[0].id,c.key)
  const d=purchase(s.id,'D')
  pay(d,900)
  const last=ok(svc.getSupplierPurchases({supplierId:s.id,beforeId:c.key,limit:1}))
  assert.equal(last.more,false)
  assert.equal(last.items[0].id,a.key)
  assert.equal(last.items[0].sentMinor,900)
  assert.equal(last.items[0].refundedMinor,450)
  assert.equal(last.items[0].returnedMinor,450)
  const before=history(db)
  const changed=ok(svc.saveSupplier(edit(s,'Renamed')))
  const archived=ok(svc.setSupplierActive({expected:changed,active:false}))
  assert.throws(()=>purchase(s.id,'Blocked'),/Supplier unavailable/)
  assert.deepEqual(history(db),before)
  integrity(db)
  auth.dispose()
  db.close()
  const reopened=open()
  const manager=createAuthService(reopened)
  try {
    assert.equal((await manager.login({username:'manager',password})).ok,true)
    const api=createSupplierService(reopened,createPermissionService(manager,policy))
    assert.deepEqual(ok(api.getSupplier(s.id)),archived)
    const invoices=ok(api.getSupplierPurchases({supplierId:s.id})).items
    assert.deepEqual(invoices.map(i=>i.supplierInvoiceNo),['EXT-D','EXT-C','EXT-A'])
    assert.ok(invoices.every(i=>i.supplierName===s.name && i.balanceMinor===0))
    assert.equal(ok(api.getSupplierBalance(s.id)).owedMinor,0)
    assert.deepEqual(ok(api.lookupSuppliers({search:'Renamed'})).items,[])
    ok(api.setSupplierActive({expected:archived,active:true}))
    assert.deepEqual(history(reopened),before)
    integrity(reopened)
  } finally {manager.dispose()}
})

test('real logins enforce edition, lock, role, purchase privacy and archived exclusion',async t=>{
  const {db,svc,auth}=await shop(t)
  const s=ok(svc.saveSupplier(draft('نــور Trade','01012345678')))
  const hidden=ok(svc.saveSupplier(draft('نور Trade','01099995678')))
  ok(svc.setSupplierActive({expected:hidden,active:false}))
  const standard=createSupplierService(db,createPermissionService(auth,createPolicy(true,'pro')))
  function denied(api){
    fails(api.getSupplier(s.id),'FORBIDDEN')
    fails(api.listSuppliers(),'FORBIDDEN')
    fails(api.getSupplierBalance(999),'FORBIDDEN')
    fails(api.getSupplierPurchases({supplierId:s.id}),'FORBIDDEN')
    fails(api.lookupSuppliers({search:'Trade'}),'FORBIDDEN')
    fails(api.saveSupplier(edit(s,'Denied')),'FORBIDDEN')
    fails(api.setSupplierActive({expected:s,active:false}),'FORBIDDEN')
  }
  denied(standard)
  const before=profiles(db)
  await auth.logout()
  denied(svc)
  assert.equal((await auth.login({username:'cashier',password})).ok,true)
  denied(svc)
  await auth.logout()
  assert.equal((await auth.login({username:'manager',password})).ok,true)
  for(const search of ['نور','TRADE','٥٦٧٨','۰۱۰ ۱۲۳۴-۵۶۷۸']){
    assert.deepEqual(ok(svc.lookupSuppliers({search})),{
      items:[{id:s.id,name:s.name,phoneLast4:'5678'}],more:false})
  }
  for(const search of ['01012','0101','Confidential','Private address','%','_']){
    assert.deepEqual(ok(svc.lookupSuppliers({search})),{items:[],more:false})
  }
  fails(svc.lookupSuppliers({search:'Trade',active:false}),'INVALID_INPUT')
  auth.systemLock()
  denied(svc)
  assert.deepEqual(profiles(db),before)
  integrity(db)
})
