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
  const root = mkdtempSync(join(tmpdir(), 'aura-purchases-'))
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
  return {policy,file,open,db,auth,api,suppliers,inventory,supplier,userId:state.state.user.id}
}

// All workers must authorize against the same committed state before release.
// Do not depend on scheduler timing, sleeps or a particular winner.
async function compete(file, method, inputs, beforeRelease = () => {}) {
  const gate = new Int32Array(new SharedArrayBuffer(4))
  const workers = []
  try {
    const jobs = inputs.map((input, index) => {
      const username = index === 0 ? 'manager' : 'admin'
      const worker = new Worker(new URL('./purchase-worker.mjs', import.meta.url), {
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
const settle=(purchaseId,expectedBalanceMinor=228)=>({
  purchaseId,expectedBalanceMinor,payments:[part(200,'transfer','T1'),part(28,'wallet','W1')]
})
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
function verifyStock(r,count,opening=0){
  const balances=ok(r.inventory.listBalances()).items
  assert.equal(balances.find(b=>b.variantId===1).quantityScaled,2*count)
  assert.equal(balances.find(b=>b.variantId===2).quantityScaled,opening+1250*count)
  for(const [variantId,qty] of [[1,2],[2,1250]]){
    const history=ok(r.inventory.getHistory({variantId,movementType:'purchase'})).items
    assert.equal(history.length,count)
    assert.ok(history.every(m=>m.quantityChangeScaled===qty))
  }
  const linked=r.db.prepare(`SELECT count(*) n FROM purchases p JOIN purchase_items i ON i.purchase_id=p.id
    JOIN stock_movements m ON m.id=i.movement_id WHERE m.user_id=p.user_id AND
    m.variant_id=i.variant_id AND m.quantity_change_scaled=i.quantity_scaled AND m.movement_type='purchase'`).get().n
  assert.equal(linked,count*2)
  assert.equal(r.db.prepare("SELECT count(*) n FROM stock_movements WHERE movement_type='purchase'").get().n,linked)
  integrity(r.db)
}
test('two employee logins receive distinct sequential invoices and additive fractional stock',async t=>{
  const r=await shop(t)
  ok(r.inventory.recordOpening({variantId:2,quantityScaled:375,notes:'Initial count'}))
  const winners=await compete(r.file,'postPurchase',[request(r,'A'),request(r,'B')])
  assert.deepEqual(winners.map(w=>ok(w.result).invoiceNo).sort(),['PUR-000001','PUR-000002'])
  for(const {result,employeeId} of winners){
    const {purchaseId}=ok(result)
    const invoice=ok(r.api.getPurchase({purchaseId}))
    assert.equal(invoice.employeeId,employeeId)
    assert.equal(invoice.balanceMinor,228)
    assert.deepEqual(invoice.lines.map(l=>[l.quantityScaled,l.totalMinor]),[[2,170],[1250,358]])
    assert.deepEqual(ok(r.api.listPurchasePayments({purchaseId})).items.map(p=>p.employeeId),[employeeId,employeeId])
  }
  assert.equal(account(r).owedMinor,456)
  verifyStock(r,2,375)
})

test('case-equivalent supplier references post once and consume only one invoice number',async t=>{
  const r=await shop(t)
  const attempts=await compete(r.file,'postPurchase',[request(r,'INV-A'),request(r,'inv-a')])
  assert.equal(attempts.filter(a=>a.result.ok).length,1)
  fails(attempts.find(a=>!a.result.ok).result,'DUPLICATE_INVOICE')
  verifyStock(r,1)
  assert.equal(account(r).balanceMinor,228)
  assert.equal(r.db.prepare('SELECT count(*) n FROM supplier_payments').get().n,2)
  assert.equal(post(r,'B').invoiceNo,'PUR-000002')
  verifyStock(r,2)
})

test('simultaneous split settlements of the same balance commit once and preserve stock',async t=>{
  const r=await shop(t),p=post(r)
  const before=r.db.prepare('SELECT * FROM stock_movements ORDER BY id').all()
  const attempts=await compete(r.file,'payPurchase',[settle(p.purchaseId),settle(p.purchaseId)])
  assert.equal(attempts.filter(a=>a.result.ok).length,1)
  const winner=attempts.find(a=>a.result.ok)
  fails(attempts.find(a=>!a.result.ok).result,'STALE_RECORD')
  assert.deepEqual(ok(winner.result),{purchaseId:p.purchaseId,paidMinor:528,balanceMinor:0})
  const entries=ok(r.api.listPurchasePayments({purchaseId:p.purchaseId})).items
  assert.deepEqual(entries.map(e=>[e.method,e.amountMinor,e.employeeId]),[
    ['wallet',28,winner.employeeId],['transfer',200,winner.employeeId],
    ['card',200,r.userId],['cash',100,r.userId]])
  assert.deepEqual(r.db.prepare('SELECT * FROM stock_movements ORDER BY id').all(),before)
  assert.equal(account(r).owedMinor,0)
  verifyStock(r,1)
})

test('parallel settlements on different invoices independently reduce the same supplier debt',async t=>{
  const r=await shop(t),a=post(r,'A'),b=post(r,'B')
  const attempts=await compete(r.file,'payPurchase',[settle(a.purchaseId),
    {purchaseId:b.purchaseId,expectedBalanceMinor:228,payments:[part(128,'wallet')]}])
  assert.deepEqual(attempts.map(a=>ok(a.result).balanceMinor),[0,100])
  assert.equal(account(r).owedMinor,100)
  const pending=ok(r.api.listPurchases({balance:'outstanding'})).items
  assert.deepEqual(pending.map(i=>i.purchaseId),[b.purchaseId])
  verifyStock(r,2)
})

test('revoking a manager after authorization cancels the pending settlement',async t=>{
  const r=await shop(t),p=post(r)
  const before=ledger(r.db)
  const [attempt]=await compete(r.file,'payPurchase',[settle(p.purchaseId)],()=>{
    r.db.exec("UPDATE users SET is_active=0 WHERE username='manager'")
  })
  fails(attempt.result,'FORBIDDEN')
  assert.deepEqual(ledger(r.db),before)
  assert.equal(account(r).owedMinor,228)
  integrity(r.db)
})

test('failed second line or second payment rolls back the whole invoice and number',async t=>{
  const r=await shop(t),reader=r.open(),input=request(r)
  const before=ledger(reader)
  for(const target of ["purchase_items WHEN NEW.variant_id=2","supplier_payments WHEN NEW.method='card'"]){
    r.db.exec(`CREATE TEMP TRIGGER fault AFTER INSERT ON ${target}
      BEGIN SELECT RAISE(FAIL,'private diagnostic'); END`)
    fails(r.api.postPurchase(input),'FAILED')
    integrity(r.db)
    assert.deepEqual(ledger(reader),before)
    r.db.exec('DROP TRIGGER fault')
  }
  assert.equal(ok(r.api.postPurchase(input)).invoiceNo,'PUR-000001')
  assert.equal(account(r).owedMinor,228)
  verifyStock(r,1)
})

test('overpayment and deferred commit failure leave the original split intact and retryable',async t=>{
  const r=await shop(t),p=post(r),reader=r.open()
  const before=ledger(reader),input=settle(p.purchaseId)
  fails(r.api.payPurchase({...input,payments:[part(229)]}),'INVALID_PAYMENT')
  assert.deepEqual(ledger(reader),before)
  r.db.exec(`CREATE TABLE broken(id INTEGER REFERENCES purchases(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TEMP TRIGGER late AFTER INSERT ON supplier_payments
    BEGIN INSERT INTO broken VALUES(-1); END`)
  fails(r.api.payPurchase(input),'FAILED')
  integrity(r.db)
  assert.deepEqual(ledger(reader),before)
  assert.equal(account(r).owedMinor,228)
  r.db.exec('DROP TRIGGER late')
  assert.equal(ok(r.api.payPurchase(input)).balanceMinor,0)
  assert.equal(account(r).owedMinor,0)
  verifyStock(r,1)
})

const rename=r=>ok(r.suppliers.saveSupplier({mode:'edit',expected:r.supplier,
  values:{name:'Renamed',phone:null,address:null,notes:null}}))

test('invalid precision, forged attribution and stale supplier quotes cannot create inventory',async t=>{
  const r=await shop(t),input=request(r),before=ledger(r.db)
  for(const [index,quantity] of [[0,'1.5'],[1,'1.0001']]){
    const bad=structuredClone(input)
    bad.draft.lines[index].quantity=quantity
    fails(r.api.postPurchase(bad),'INVALID_QUANTITY')
  }
  fails(r.api.postPurchase({...input,employeeId:123}),'INVALID_INPUT')
  rename(r)
  fails(r.api.postPurchase(input),'STALE_RECORD')
  assert.deepEqual(ledger(r.db),before)
  integrity(r.db)
})

test('another login sees original prices and names after archiving and reopening',async t=>{
  const r=await shop(t),p=post(r,'ARCH',[part(528)])
  const before=ok(r.api.getPurchase({purchaseId:p.purchaseId}))
  ok(r.suppliers.setSupplierActive({expected:rename(r),active:false}))
  r.db.exec("UPDATE product_variants SET name_en='Green',cost_minor=1 WHERE id=2")
  r.auth.dispose()
  r.db.close()
  const db=r.open(),manager=createAuthService(db)
  try{
    assert.ok((await manager.login({username:'manager',password})).ok)
    const api=createPurchaseService(db,createPermissionService(manager,r.policy))
    const detail=ok(api.getPurchase({purchaseId:p.purchaseId}))
    assert.deepEqual(detail,before)
    assert.equal(detail.supplierName,'نور Trade')
    assert.equal(detail.lines[1].itemName,'Ribbon / Blue')
    assert.equal(detail.lines[1].unitCostMinor,302)
    assert.equal(detail.balanceMinor,0)
    integrity(db)
  }finally{manager.dispose()}
})

test('cashier and Standard edition cannot read or settle Pro invoices',async t=>{
  const r=await shop(t),p=post(r),before=ledger(r.db)
  const cashier=createAuthService(r.db)
  try{
    assert.ok((await cashier.login({username:'cashier',password})).ok)
    for(const permissions of [createPermissionService(cashier,r.policy),
      createPermissionService(r.auth,createPolicy(false,'standard'))]){
      const api=createPurchaseService(r.db,permissions)
      fails(api.getPurchase({purchaseId:p.purchaseId}),'FORBIDDEN')
      fails(api.payPurchase(settle(p.purchaseId)),'FORBIDDEN')
    }
    assert.deepEqual(ledger(r.db),before)
    integrity(r.db)
  }finally{cashier.dispose()}
})
