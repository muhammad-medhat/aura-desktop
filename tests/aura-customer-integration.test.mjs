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
import { createCustomerService } from '../src/main/services/customerService.ts'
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

async function shop(t, edition = 'standard') {
  const root = mkdtempSync(join(tmpdir(), 'aura-customer-'))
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
    SELECT 1,1,id,'RG-1',500,1250 FROM units WHERE code='pcs'`)
  const auth = createAuthService(db)
  sessions.push(auth)
  const state = await auth.login({ username:'admin', password })
  assert.equal(state.ok, true)
  const policy = createPolicy(edition === 'standard', edition)
  assert.equal(policy.info.edition, edition)
  const svc = createCustomerService(db, createPermissionService(auth, policy))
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
      const worker = new Worker(new URL('./customer-worker.mjs', import.meta.url), {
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
      assert.ok(checks.includes(true))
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
const profiles = db => db.prepare('SELECT * FROM customers ORDER BY id').all()
function winner(results,code) {
  assert.equal(results.filter(r=>r.ok).length,1)
  fails(results.find(r=>!r.ok),code)
  return results.find(r=>r.ok).data
}

test('simultaneous local registrations reserve one normalized phone, including after archive',async t=>{
  const {svc,file,db}=await shop(t)
  const requests=[draft('First','٠١٢ ٣٤٥٦-٧٨٩٠'),draft('Second','01234567890')]
  const customer=winner(await compete(file,'saveCustomer',requests),'DUPLICATE_PHONE')
  assert.equal(customer.phone,'01234567890')
  assert.equal(profiles(db).length,1)
  assert.deepEqual(ok(svc.getCustomer(customer.id)),customer)
  ok(svc.setCustomerActive({expected:customer,active:false}))
  fails(svc.saveCustomer(draft('Third','۰۱۲۳۴۵۶۷۸۹۰')),'DUPLICATE_PHONE')
  integrity(db)
})

test('two registrations without phones both commit even with identical names',async t=>{
  const {file,db}=await shop(t)
  const results=await compete(file,'saveCustomer',[draft('Same'),draft('Same','  ')])
  const saved=results.map(ok)
  assert.notEqual(saved[0].id,saved[1].id)
  assert.deepEqual(profiles(db).map(c=>c.phone),[null,null])
  integrity(db)
})

test('competing edits of one snapshot commit exactly one complete draft',async t=>{
  const {file,db,svc}=await shop(t)
  const original=ok(svc.saveCustomer(draft('Original')))
  const changes=[edit(original,'Alice','1234567'),edit(original,'Bob','7654321')]
  const results=await compete(file,'saveCustomer',changes)
  const saved=winner(results,'STALE_RECORD')
  assert.deepEqual(saved,{...original,...changes[results.findIndex(r=>r.ok)].values})
  assert.deepEqual(ok(svc.getCustomer(original.id)),saved)
  integrity(db)
})

test('concurrent profiles cannot claim the same international number',async t=>{
  const {file,db,svc}=await shop(t)
  const originals=['Alice','Bob'].map(name=>ok(svc.saveCustomer(draft(name))))
  const requests=[edit(originals[0],'First','+20 1234567890'),edit(originals[1],'Second','۰۰۲۰۱۲۳۴۵۶۷۸۹۰')]
  const results=await compete(file,'saveCustomer',requests)
  assert.equal(winner(results,'DUPLICATE_PHONE').phone,'+201234567890')
  const loser=originals[results.findIndex(r=>!r.ok)]
  assert.deepEqual(ok(svc.getCustomer(loser.id)),loser)
  integrity(db)
})

test('role revoked by another connection after authorization blocks the pending update',async t=>{
  const {file,db,svc}=await shop(t)
  const c=ok(svc.saveCustomer(draft('Original')))
  const [result]=await compete(file,'saveCustomer',[edit(c,'Changed')],()=>{
    db.exec("UPDATE users SET role_id=(SELECT id FROM roles WHERE code='cashier') WHERE username='manager'")
  })
  fails(result,'FORBIDDEN')
  assert.deepEqual(ok(svc.getCustomer(c.id)),c)
  integrity(db)
})

test('late failures roll back registration, editing, archival and reactivation',async t=>{
  const {db,svc,open}=await shop(t)
  const reader=open()
  function reject(event,run) {
    const before=profiles(reader)
    db.exec(`CREATE TEMP TRIGGER fail_write AFTER ${event} ON customers
      BEGIN SELECT RAISE(FAIL,'private SQLite error'); END`)
    fails(run(),'FAILED')
    db.exec('DROP TRIGGER fail_write')
    assert.equal(db.isTransaction,false)
    reader.exec('BEGIN IMMEDIATE; ROLLBACK')
    assert.deepEqual(profiles(reader),before)
    integrity(db)
  }
  const request=draft('Original','01234567890')
  reject('INSERT',()=>svc.saveCustomer(request))
  const customer=ok(svc.saveCustomer(request))
  reject('UPDATE OF name',()=>svc.saveCustomer(edit(customer,'Changed','1234567')))
  const archive=()=>svc.setCustomerActive({expected:customer,active:false})
  reject('UPDATE OF is_active',archive)
  const archived=ok(archive())
  const activate=()=>svc.setCustomerActive({expected:archived,active:true})
  reject('UPDATE OF is_active',activate)
  assert.deepEqual(ok(activate()),customer)
})

// Seed linked invoices directly because sales posting belongs to a separate service.
function seedInvoices(db,customer,userId) {
  const move=db.prepare(`INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled)
    VALUES(1,?,?,?)`)
  db.exec('BEGIN IMMEDIATE')
  try {
    move.run(userId,'opening',10)
    for(const no of ['S1','S2']) {
      const sale=db.prepare('INSERT INTO sales(invoice_no,customer_id,customer_name,user_id) VALUES(?,?,?,?)')
        .run(no,customer.id,customer.name,userId).lastInsertRowid
      const movement=move.run(userId,'sale',-1).lastInsertRowid
      const item=db.prepare(`INSERT INTO sale_items(sale_id,variant_id,movement_id,sku,item_name,unit_code,
        quantity_scaled,unit_price_minor,unit_cost_minor,gross_minor,discount_minor)
        VALUES(?,1,?,'RG-1','Ring','pcs',1,1250,500,1250,250)`).run(sale,movement).lastInsertRowid
      const payment=db.prepare("INSERT INTO payments(sale_id,user_id,direction,method,amount_minor) VALUES(?,?,?,'cash',?)")
      payment.run(sale,userId,'receipt',400)
      if(no==='S2') {
        payment.run(sale,userId,'receipt',600)
        const returned=move.run(userId,'customer_return',1).lastInsertRowid
        db.prepare(`INSERT INTO sale_items(sale_id,variant_id,movement_id,original_item_id,sku,item_name,unit_code,
          quantity_scaled,unit_price_minor,unit_cost_minor,gross_minor,discount_minor)
          VALUES(?,1,?,?,'RG-1','Ring','pcs',1,1250,500,1250,250)`).run(sale,returned,item)
        payment.run(sale,userId,'refund',400)
      }
    }
    db.exec('COMMIT')
  } catch(error) {
    if(db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}
const history=db=>['sales','sale_items','payments','stock_movements','sale_balances','customer_balances']
  .map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY 1').all())

test('debt and refund stay independent, snapshots survive edits, settlement, archive and reopen',async t=>{
  const {db,open,svc,userId,auth}=await shop(t,'pro')
  const c=ok(svc.saveCustomer(draft('Original')))
  seedInvoices(db,c,userId)
  const before=history(db)
  const customerId=c.id
  assert.deepEqual(ok(svc.getCustomerBalance(customerId)),{customerId,owedMinor:600,refundDueMinor:600,balanceMinor:0})
  fails(svc.setCustomerActive({expected:c,active:false}),'UNSETTLED_INVOICES')
  const updated=ok(svc.saveCustomer(edit(c,'Renamed','1234567')))
  const page=ok(svc.getCustomerInvoices({customerId,limit:1}))
  assert.equal(page.more,true)
  const refund=page.items[0]
  assert.deepEqual([refund.customerName,refund.soldMinor,refund.returnedMinor,refund.receivedMinor,
    refund.refundedMinor,refund.balanceMinor],['Original',1000,1000,1000,400,-600])
  const older=ok(svc.getCustomerInvoices({customerId,beforeId:refund.id,limit:1}))
  assert.equal(older.more,false)
  assert.deepEqual(older.items.map(i=>[i.invoiceNo,i.customerName,i.balanceMinor]),[['S1','Original',600]])
  assert.deepEqual(history(db),before)
  const pay=db.prepare("INSERT INTO payments(sale_id,user_id,direction,method,amount_minor) VALUES(?,?,?,'card',600)")
  pay.run(older.items[0].id,userId,'receipt')
  fails(svc.setCustomerActive({expected:updated,active:false}),'UNSETTLED_INVOICES')
  pay.run(refund.id,userId,'refund')
  const settled=history(db)
  const archived=ok(svc.setCustomerActive({expected:updated,active:false}))
  assert.deepEqual(ok(svc.getCustomerInvoices({customerId})).items.map(i=>i.balanceMinor),[0,0])
  assert.deepEqual(history(db),settled)
  await auth.logout()
  db.close()
  const reopened=open()
  assert.deepEqual(history(reopened),settled)
  assert.equal(profiles(reopened)[0].is_active,Number(archived.active))
  integrity(reopened)
})

for(const edition of ['standard','pro']) test(edition+' checkout privacy and management boundaries across sessions',async t=>{
  const {db,svc,auth,policy}=await shop(t,edition)
  const visible=ok(svc.saveCustomer(draft('مُحَمَّد','01234567890')))
  const hidden=ok(svc.saveCustomer(draft('محمد','01234567891')))
  ok(svc.setCustomerActive({expected:hidden,active:false}))
  const before=profiles(db)
  await auth.logout()
  assert.ok((await auth.login({username:'cashier',password})).ok)
  for(const search of ['محمد','٠١٢٣٤٥٦٧٨٩٠','7890']) {
    assert.deepEqual(ok(svc.lookupCustomers({search})),{
      items:[{id:visible.id,name:visible.name,phoneLast4:'7890'}],more:false
    })
  }
  for(const search of ['01234','7891','Confidential','Private address']) {
    assert.deepEqual(ok(svc.lookupCustomers({search})).items,[])
  }
  fails(svc.lookupCustomers({search:'محمد',active:false}),'INVALID_INPUT')
  fails(svc.getCustomer(visible.id),'FORBIDDEN')
  fails(svc.getCustomerInvoices({customerId:visible.id}),'FORBIDDEN')
  fails(svc.getCustomerBalance(visible.id),'FORBIDDEN')
  fails(svc.listCustomers(),'FORBIDDEN')
  fails(svc.saveCustomer(edit(visible,'Changed')),'FORBIDDEN')
  fails(svc.setCustomerActive({expected:visible,active:false}),'FORBIDDEN')
  const features={...policy.info.features,sales:false}
  const limited=createCustomerService(db,createPermissionService(auth,{...policy,info:{...policy.info,features}}))
  fails(limited.lookupCustomers({search:'محمد'}),'FORBIDDEN')
  await auth.lock()
  fails(svc.lookupCustomers({search:'محمد'}),'FORBIDDEN')
  assert.deepEqual(profiles(db),before)
  integrity(db)
})
