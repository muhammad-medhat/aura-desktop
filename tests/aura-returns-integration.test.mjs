import { createReturnsService } from '../src/main/services/returnsService.ts'
import { createSalesCartService } from '../src/main/services/salesCartService.ts'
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
  const root = mkdtempSync(join(tmpdir(), 'aura-returns-'))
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
    SELECT 1,1,id,'RG-1',500,1250 FROM units WHERE code='pcs';
    INSERT INTO products(id,name_en) VALUES(2,'Cord');
    INSERT INTO product_variants(id,product_id,unit_id,sku,barcode,cost_minor,price_minor)
    SELECT 2,2,id,'CORD','00123',50,200 FROM units WHERE code='m';
    INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled)
    SELECT 1,id,'opening',2 FROM users WHERE username='admin';
    INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled)
    SELECT 2,id,'opening',1250 FROM users WHERE username='admin';
    INSERT INTO customers(name) VALUES('Ali')`)
  const auth = createAuthService(db)
  sessions.push(auth)
  const state = await auth.login({ username:'admin', password })
  assert.equal(state.ok, true)
  const policy = createPolicy(edition === 'standard', edition)
  assert.equal(policy.info.edition, edition)
  const svc = createCustomerService(db, createPermissionService(auth, policy))
  const sales = createSalesCartService(db,createPermissionService(auth,policy))
  const returns = createReturnsService(db,createPermissionService(auth,policy))
  return { file, open, db, auth, svc, sales, returns, edition }
}

// All workers must authorize against the same committed state before release.
// Do not depend on scheduler timing, sleeps or a particular winner.
async function compete({file,edition}, inputs, beforeRelease) {
  const gate = new Int32Array(new SharedArrayBuffer(4))
  const workers = []
  try {
    const jobs = inputs.map(({method,input}, index) => {
      const username = index === 0 ? 'manager' : 'admin'
      const worker = new Worker(new URL('./returns-worker.mjs', import.meta.url), {
        workerData:{ file, username, password, gate, input, method, edition }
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
      beforeRelease?.()
      Atomics.store(gate, 0, 1)
      Atomics.notify(gate, 0)
    })
    const [, results] = await Promise.all([start, Promise.all(jobs.map(j => j.finished))])
    return results.map(({ result, checks }) => {
      assert.ok(checks.includes(false))
      if (result.code!=='FORBIDDEN') assert.ok(checks.includes(true))
      return result
    })
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()))
  }
}

const card = amountMinor => ({method:'card',amountMinor})
const cash = tenderedMinor => ({method:'cash',tenderedMinor})
const empty = {lines:[],customerId:null,discountMinor:0}
const ring = {mode:'sku',sku:'RG-1'}
const cord = {mode:'barcode',barcode:'00123'}
function order(sales,cart,payments) {
  return {...cart,expectedTotalMinor:ok(sales.quoteSale(cart)).totalMinor,payments}
}
function stock(db) {
  return db.prepare('SELECT sum(quantity_change_scaled) n FROM stock_movements GROUP BY variant_id ORDER BY variant_id')
    .all().map(r=>r.n)
}
function ledger(db) {
  return ['sales','sale_items','payments','stock_movements','sale_balances','customer_balances','settings']
    .map(table=>db.prepare('SELECT * FROM '+table).all())
}

const full={mode:'full'}
const payout=amountMinor=>({method:'cash',amountMinor})
function sell(ctx,source=ring,paid=1250){
  const cart=ok(ctx.sales.addItem({...empty,customerId:1},source,source===cord?'١٫٢٥٠':'1')).cart
  return ok(ctx.sales.postSale(order(ctx.sales,cart,paid?[cash(paid)]:[]))).saleId
}
function returnRequest(ctx,saleId,refunds=[],selection=full){
  const expected=ok(ctx.returns.getInvoice({saleId})).revision
  const request={saleId,expected,selection}
  const quote=ok(ctx.returns.quoteReturn(request))
  return {...request,reason:'مقاس غير مناسب',expectedReturnMinor:quote.returnMinor,
    expectedRefundableMinor:quote.refundableMinor,refunds}
}
function refundRequest(ctx,saleId,refunds){
  const invoice=ok(ctx.returns.getInvoice({saleId}))
  return {saleId,expected:invoice.revision,expectedRefundableMinor:invoice.refundDueMinor,refunds}
}
function account(ctx,debt,pending){
  assert.deepEqual(ok(ctx.svc.getCustomerBalance(1)),{
    customerId:1,owedMinor:debt,refundDueMinor:pending,balanceMinor:debt-pending
  })
}
function durable(ctx){
  const fresh=ctx.open()
  try {
    assert.deepEqual(ledger(fresh),ledger(ctx.db))
    integrity(fresh)
    integrity(ctx.db)
  } finally {fresh.close()}
}
async function race(ctx,method,input){
  const results=await compete(ctx,[{method,input},{method,input}])
  assert.equal(results.filter(r=>r.ok).length,1,JSON.stringify(results))
  const winner=results.findIndex(r=>r.ok)
  fails(results[1-winner],'STALE_INVOICE')
  fails(ctx.returns[method](input),'STALE_INVOICE')
  return {user:winner===0?'manager':'admin',result:results[winner].data}
}

test('simultaneous partial returns restore fractional stock and pay a split refund exactly once',async t=>{
  const ctx=await shop(t)
  const id=sell(ctx,cord,250)
  const selection={mode:'partial',lines:[{originalItemId:1,quantityScaled:625}]}
  const input=returnRequest(ctx,id,[payout(50),card(75)],selection)
  const {user,result}=await race(ctx,'postReturn',input)
  assert.deepEqual([result.returnedMinor,result.refundedMinor,result.balanceMinor],[125,125,0])
  assert.deepEqual(stock(ctx.db),[2,625])
  const page=ok(ctx.returns.listHistory())
  assert.equal(page.items.length,3)
  assert.ok(page.items.every(i=>i.employeeName===user && i.saleId===id))
  assert.equal(page.items.find(i=>i.kind==='return').reason,input.reason)
  const rest=ok(ctx.returns.postReturn(returnRequest(ctx,id)))
  assert.equal(rest.returnedMinor,125)
  assert.deepEqual(stock(ctx.db),[2,1250])
  account(ctx,0,125)
  assert.equal(ok(ctx.returns.getInvoice({saleId:id})).eligible,false)
  durable(ctx)
})

test('simultaneous settlements of one pending balance cannot duplicate the payout',async t=>{
  const ctx=await shop(t)
  const id=sell(ctx)
  ok(ctx.returns.postReturn(returnRequest(ctx,id)))
  const original=ledger(ctx.db)
  const {result,user}=await race(ctx,'postRefund',refundRequest(ctx,id,[card(300),payout(200)]))
  assert.equal(result.balanceMinor,-750)
  assert.equal(result.paymentIds.length,2)
  const page=ok(ctx.returns.listHistory({kind:'refund'}))
  assert.equal(page.items.length,2)
  assert.ok(page.items.every(i=>i.employeeName===user))
  account(ctx,0,750)
  fails(ctx.returns.postRefund(refundRequest(ctx,id,[payout(751)])),'INVALID_REFUND')
  ok(ctx.returns.postRefund(refundRequest(ctx,id,[payout(750)])))
  account(ctx,0,0)
  const final=ledger(ctx.db)
  for(const i of [0,1,3,6]) assert.deepEqual(final[i],original[i])
  assert.equal(final[2].length,4)
  durable(ctx)
})

test('independent Pro invoices keep debt and refund obligations separate across simultaneous writes',async t=>{
  const ctx=await shop(t,'pro')
  const first=sell(ctx,ring,500)
  const second=sell(ctx,ring,1000)
  const third=sell(ctx,cord,0)
  account(ctx,1250,0)
  const results=await compete(ctx,[
    {method:'postReturn',input:returnRequest(ctx,first,[card(250)])},
    {method:'postReturn',input:returnRequest(ctx,second,[payout(1000)])}
  ])
  assert.deepEqual(results.map(r=>ok(r).balanceMinor),[-250,0])
  account(ctx,250,250)
  assert.deepEqual(stock(ctx.db),[2,0])
  ok(ctx.returns.postRefund(refundRequest(ctx,first,[payout(250)])))
  account(ctx,250,0)
  const unpaid=ok(ctx.returns.postReturn(returnRequest(ctx,third)))
  assert.deepEqual(unpaid.paymentIds,[])
  account(ctx,0,0)
  assert.deepEqual(stock(ctx.db),[2,1250])
  durable(ctx)
})

test('revoking a role after initial authorization blocks the pending operation',async t=>{
  const ctx=await shop(t)
  const id=sell(ctx)
  const input=returnRequest(ctx,id,[payout(1250)])
  const before=ledger(ctx.db)
  const [result]=await compete(ctx,[{method:'postReturn',input}],()=>{
    ctx.db.exec("UPDATE users SET role_id=(SELECT id FROM roles WHERE code='cashier') WHERE username='manager'")
  })
  fails(result,'FORBIDDEN')
  assert.deepEqual(ledger(ctx.db),before)
  ok(await ctx.auth.logout())
  ok(await ctx.auth.login({username:'cashier',password}))
  fails(ctx.returns.postReturn(input),'FORBIDDEN')
  fails(ctx.returns.listHistory(),'FORBIDDEN')
  assert.deepEqual(ledger(ctx.db),before)
  durable(ctx)
})

test('second refund failure and deferred commit failure roll back all ledgers before clean retry',async t=>{
  const ctx=await shop(t)
  const {db,sales,returns}=ctx
  const first=ok(sales.addItem({...empty,customerId:1},ring)).cart
  const cart=ok(sales.addItem(first,cord,'1.250')).cart
  const id=ok(sales.postSale(order(sales,{...cart,discountMinor:100},[cash(1400)]))).saleId
  const input=returnRequest(ctx,id,[payout(400),card(1000)])
  const before=ledger(db)
  db.exec('CREATE TABLE commit_probe (n INTEGER REFERENCES sales(id) DEFERRABLE INITIALLY DEFERRED)')
  for(const action of ["SELECT RAISE(ABORT,'forced')","INSERT INTO commit_probe VALUES(-1)"]){
    db.exec(`CREATE TRIGGER fail_last AFTER INSERT ON payments WHEN NEW.direction='refund' AND NEW.method='card'
      BEGIN ${action}; END`)
    fails(returns.postReturn(input),'FAILED')
    assert.deepEqual(ledger(db),before)
    assert.equal(db.prepare('SELECT count(*) n FROM commit_probe').get().n,0)
    durable(ctx)
    db.exec('DROP TRIGGER fail_last')
  }
  const result=ok(returns.postReturn(input))
  assert.deepEqual([result.returnedMinor,result.refundedMinor,result.paymentIds.length],[1400,1400,2])
  assert.deepEqual(stock(db),[2,1250])
  account(ctx,0,0)
  durable(ctx)
})

test('a new return and a pending payout share one revision and reconcile after re-quoting',async t=>{
  const ctx=await shop(t)
  const id=sell(ctx,cord,250)
  const half={mode:'partial',lines:[{originalItemId:1,quantityScaled:625}]}
  ok(ctx.returns.postReturn(returnRequest(ctx,id,[],half)))
  account(ctx,0,125)
  const actions=[{method:'postReturn',input:returnRequest(ctx,id)},
    {method:'postRefund',input:refundRequest(ctx,id,[payout(125)])}]
  const results=await compete(ctx,actions)
  assert.equal(results.filter(r=>r.ok).length,1,JSON.stringify(results))
  const stale=results.findIndex(r=>!r.ok)
  fails(results[stale],'STALE_INVOICE')
  if(stale===0){
    account(ctx,0,0)
    assert.deepEqual(stock(ctx.db),[2,625])
    ok(ctx.returns.postReturn(returnRequest(ctx,id)))
  }else{
    account(ctx,0,250)
    assert.deepEqual(stock(ctx.db),[2,1250])
    ok(ctx.returns.postRefund(refundRequest(ctx,id,[payout(125)])))
  }
  account(ctx,0,125)
  assert.deepEqual(stock(ctx.db),[2,1250])
  const page=ok(ctx.returns.listHistory({invoice:{saleId:id}}))
  assert.equal(page.items.length,3)
  assert.deepEqual(page.invoices,[{saleId:id,invoiceNo:'INV-000001',returnedMinor:250,
    refundedMinor:125,balanceMinor:-125,refundDueMinor:125}])
  durable(ctx)
})
