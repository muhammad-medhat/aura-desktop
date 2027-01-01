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
import { createPurchaseService } from '../src/main/services/purchaseService.ts'
import { createInventoryService } from '../src/main/services/inventoryService.ts'
import { createPurchaseReturnService } from '../src/main/services/purchaseReturnService.ts'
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

async function shop(t) {
  const root = mkdtempSync(join(tmpdir(), 'aura-purchase-returns-'))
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
  const policy = createPolicy(false,'pro')
  assert.equal(policy.info.edition,'pro')
  db.exec(`INSERT INTO products(id,name_en) VALUES(2,'Ribbon');
    INSERT INTO product_variants(id,product_id,unit_id,sku,barcode,name_en,cost_minor,price_minor)
    SELECT 2,2,id,'BL','00123','Blue',250,600 FROM units WHERE code='m'`)
  const perms=createPermissionService(auth,policy)
  const suppliers=createSupplierService(db,perms)
  const inventory=createInventoryService(db,perms)
  const api=createPurchaseService(db,perms)
  const supplier=ok(suppliers.saveSupplier({mode:'create',values:{
    name:'نور Trade',phone:'01012345678',address:null,notes:'Private'}}))
  return {returns:createPurchaseReturnService(db,perms),policy,file,open,db,auth,api,suppliers,inventory,supplier,userId:state.state.user.id}
}

// All workers must authorize against the same committed state before release.
// Do not depend on scheduler timing, sleeps or a particular winner.
async function compete(file, method, inputs, beforeRelease = () => {}) {
  const gate = new Int32Array(new SharedArrayBuffer(4))
  const workers = []
  try {
    const jobs = inputs.map((input, index) => {
      const username = index === 0 ? 'manager' : 'admin'
      const worker = new Worker(new URL('./purchase-return-worker.mjs', import.meta.url), {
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
    return results.map(({ result, checks, employeeId }) => {
      assert.ok(checks.includes(false))
      if (result.code !== 'FORBIDDEN') assert.ok(checks.includes(true))
      return { result, employeeId }
    })
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()))
  }
}

const part=(amountMinor,method='cash',reference=null)=>({amountMinor,method,reference})
const split=()=>[part(100),part(200,'card','POS-1')]
function request(r,ref='A1',payments=split()){
  const draft={supplierId:r.supplier.id,supplierInvoiceNo:ref,discountMinor:30,lines:[
    {variantId:1,quantity:'2',unitCostMinor:100,discountMinor:20},
    {variantId:2,quantity:'١٫٢٥',unitCostMinor:302,discountMinor:0}
  ]}
  const expected=ok(r.api.quotePurchase(draft))
  assert.deepEqual([expected.grossMinor,expected.discountMinor,expected.totalMinor],[578,50,528])
  return {draft,expected,payments}
}
const post=(r,...args)=>ok(r.api.postPurchase(request(r,...args)))
const account=r=>ok(r.suppliers.getSupplierBalance(r.supplier.id))
const ledger=db=>['purchases','purchase_items','supplier_payments','stock_movements','inventory_balances',
  'purchase_balances','supplier_balances','settings'].map(k=>db.prepare('SELECT * FROM '+k+' ORDER BY 1').all())
const history=(r,filter={})=>ok(r.returns.history(filter)).items
const full={mode:'full'}
const piece={mode:'partial',lines:[{itemId:1,quantityScaled:1}]}
function prepare(r,purchaseId=1,selection=full,refunds=[]){
  const draft={purchaseId,selection}
  return {...draft,expected:ok(r.returns.quote(draft)),reason:'مقاس خاطئ',refunds}
}
const settle=(purchaseId=1,expectedPendingMinor=300,refunds=split())=>({purchaseId,expectedPendingMinor,refunds})
function winner(results,code){
  assert.equal(results.filter(a=>a.result.ok).length,1)
  fails(results.find(a=>!a.result.ok).result,code)
  return results.find(a=>a.result.ok)
}
function verify(r,pieces,metresScaled,owedMinor,refundDueMinor){
  const items=ok(r.inventory.listBalances()).items
  assert.deepEqual([1,2].map(id=>items.find(i=>i.variantId===id).quantityScaled),[pieces,metresScaled])
  assert.deepEqual(account(r),{supplierId:r.supplier.id,owedMinor,refundDueMinor,balanceMinor:owedMinor-refundDueMinor})
  const lines=history(r,{kind:'return'})
  const movements=[1,2].flatMap(variantId=>ok(r.inventory.getHistory({variantId,movementType:'supplier_return'})).items)
  assert.equal(movements.length,lines.length)
  for(const l of lines){
    const m=movements.find(x=>x.id===l.movementId)
    assert.deepEqual([m.variantId,m.quantityChangeScaled,m.userId,m.notes],
      [l.variantId,-l.quantityScaled,l.employeeId,l.reason])
  }
  integrity(r.db)
}

test('two logins submitting the same full return and split refund commit only once',async t=>{
  const r=await shop(t)
  post(r)
  const input=prepare(r,1,full,split())
  const w=winner(await compete(r.file,'post',[input,input]),'INVALID_RETURN')
  const receipt=ok(w.result)
  assert.equal(receipt.receivedMinor,300)
  assert.equal(history(r).length,4)
  assert.ok(history(r).every(e=>e.employeeId===w.employeeId))
  verify(r,0,0,0,0)
})

test('zero-credit fractional replay cannot spend the same quantity twice',async t=>{
  const r=await shop(t)
  post(r)
  const input=prepare(r,1,{mode:'partial',lines:[{itemId:2,quantity:'٠٫٠٠١'}]})
  assert.equal(input.expected.creditMinor,0)
  winner(await compete(r.file,'post',[input,input]),'STALE_RECORD')
  verify(r,2,1249,228,0)
  ok(r.returns.post(prepare(r)))
  verify(r,0,0,0,300)
})

test('two invoices competing for depleted stock cannot overspend the last fractional unit',async t=>{
  const r=await shop(t)
  post(r,'A');post(r,'B')
  ok(r.inventory.recordDamage({variantId:2,quantityScaled:1,reason:'Frayed'}))
  const w=winner(await compete(r.file,'post',[prepare(r,1),prepare(r,2)]),'INSUFFICIENT_STOCK')
  assert.equal(history(r,{purchaseId:w.result.data.purchaseId}).length,2)
  assert.equal(history(r).length,2)
  verify(r,2,1249,228,300)
})

test('two authorized collectors cannot settle the same pending refund twice',async t=>{
  const r=await shop(t)
  post(r)
  ok(r.returns.post(prepare(r)))
  const before=ledger(r.db)
  const w=winner(await compete(r.file,'receive',[settle(),settle()]),'STALE_RECORD')
  const receipts=history(r,{kind:'refund'})
  assert.deepEqual(receipts.map(p=>[p.method,p.amountMinor,p.employeeId]),
    [['card',200,w.employeeId],['cash',100,w.employeeId]])
  const after=ledger(r.db)
  for(const i of [0,1,3,4,7])assert.deepEqual(after[i],before[i])
  verify(r,0,0,0,0)
})

test('parallel collections on separate invoices reconcile gross payables and pending refunds',async t=>{
  const r=await shop(t)
  post(r,'A');post(r,'B');post(r,'C')
  for(const id of [1,2])ok(r.returns.post(prepare(r,id)))
  const results=await compete(r.file,'receive',[settle(),settle(2,300,[part(72,'wallet')])])
  assert.deepEqual(results.map(x=>ok(x.result).pendingMinor),[0,228])
  verify(r,2,1250,228,228)
  const rows=ok(r.suppliers.getSupplierPurchases({supplierId:r.supplier.id})).items
  assert.deepEqual(rows.map(x=>[x.id,x.returnedMinor,x.refundedMinor]),[[3,0,0],[2,528,72],[1,528,300]])
  fails(r.returns.receive(settle(2,228,[part(229)])),'INVALID_PAYMENT')
  ok(r.returns.receive(settle(2,228,[part(228,'transfer')])))
  verify(r,2,1250,228,0)
})

test('losing staff access between authorization and the write lock leaves both ledgers intact',async t=>{
  const r=await shop(t)
  post(r)
  const before=ledger(r.db)
  const [attempt]=await compete(r.file,'post',[prepare(r,1,full,split())],()=>{
    r.db.exec("UPDATE users SET is_active=0 WHERE username='manager'")
  })
  fails(attempt.result,'FORBIDDEN')
  assert.deepEqual(ledger(r.db),before)
  verify(r,2,1250,228,0)
})

test('a failed split during posting rolls back stock, history and both refund entries for another reader',async t=>{
  const r=await shop(t)
  post(r)
  const input=prepare(r,1,full,split()),reader=r.open(),before=ledger(reader)
  r.db.exec(`CREATE TEMP TRIGGER stop_split AFTER INSERT ON supplier_payments
    WHEN NEW.direction='refund' AND NEW.method='card'
    BEGIN SELECT RAISE(FAIL,'private diagnostic'); END`)
  fails(r.returns.post(input),'FAILED')
  assert.deepEqual(ledger(reader),before)
  assert.deepEqual(history(r),[])
  verify(r,2,1250,228,0)
  r.db.exec('DROP TRIGGER stop_split')
  ok(r.returns.post(input))
  verify(r,0,0,0,0)
})

test('deferred commit failure preserves previous receipts and supports a clean retry',async t=>{
  const r=await shop(t)
  post(r)
  ok(r.returns.post(prepare(r,1,full,[part(100)])))
  const input=settle(1,200,[part(80,'transfer'),part(120,'wallet')])
  const reader=r.open(),before=ledger(reader)
  r.db.exec(`CREATE TABLE broken(id INTEGER REFERENCES purchases(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TEMP TRIGGER late AFTER INSERT ON supplier_payments BEGIN INSERT INTO broken VALUES(-1); END`)
  fails(r.returns.receive(input),'FAILED')
  assert.deepEqual(ledger(reader),before)
  assert.equal(history(r,{kind:'refund'}).length,1)
  verify(r,0,0,0,200)
  r.db.exec('DROP TRIGGER late')
  ok(r.returns.receive(input))
  verify(r,0,0,0,0)
})

test('cashier, Standard administrator and locked session cannot inspect, return or collect',async t=>{
  const r=await shop(t)
  post(r,'A');post(r,'B')
  ok(r.returns.post(prepare(r)))
  const input=prepare(r,2),before=ledger(r.db)
  function denied(api){
    for(const result of [api.lookup({purchaseId:1}),api.search({search:'A'}),api.quote(fullDraft),
      api.post(input),api.receive(settle()),api.history(),api.detail({kind:'return',id:5})]){
      fails(result,'FORBIDDEN')
    }
  }
  const fullDraft={purchaseId:2,selection:full}
  const cashier=createAuthService(r.db)
  try{
    assert.ok((await cashier.login({username:'cashier',password})).ok)
    denied(createPurchaseReturnService(r.db,createPermissionService(cashier,r.policy)))
    denied(createPurchaseReturnService(r.db,createPermissionService(r.auth,createPolicy(false,'standard'))))
    r.auth.systemLock()
    denied(r.returns)
    assert.deepEqual(ledger(r.db),before)
    integrity(r.db)
  }finally{cashier.dispose()}
})

test('partial returns preserve prior stock and invoice snapshots across archival and reopen',async t=>{
  const r=await shop(t)
  ok(r.inventory.recordOpening({variantId:2,quantityScaled:375,notes:'Initial'}))
  post(r)
  ok(r.returns.post(prepare(r,1,piece)))
  verify(r,1,1625,143,0)
  ok(r.returns.post(prepare(r,1,full,split())))
  verify(r,0,375,0,0)
  const events=history(r)
  assert.equal(events.length,5)
  const edited=ok(r.suppliers.saveSupplier({mode:'edit',expected:r.supplier,
    values:{name:'Renamed',phone:null,address:null,notes:null}}))
  ok(r.suppliers.setSupplierActive({expected:edited,active:false}))
  r.db.exec("UPDATE product_variants SET name_en='Green',cost_minor=1 WHERE id=2")
  r.auth.dispose()
  r.db.close()
  const db=r.open(),auth=createAuthService(db)
  try{
    assert.ok((await auth.login({username:'manager',password})).ok)
    const api=createPurchaseReturnService(db,createPermissionService(auth,r.policy))
    const saved=ok(api.lookup({purchaseId:1}))
    assert.equal(saved.supplierName,'نور Trade')
    assert.equal(saved.supplierActive,false)
    assert.equal(saved.lines[1].itemName,'Ribbon / Blue')
    assert.equal(saved.lines[1].unitCostMinor,302)
    const replay=[]
    let cursor
    for(let page=0;page<3;page++){
      const result=ok(api.history({limit:2,cursor}))
      replay.push(...result.items)
      cursor=result.nextCursor
    }
    assert.equal(cursor,null)
    assert.deepEqual(replay,events)
    integrity(db)
  }finally{auth.dispose()}
})
