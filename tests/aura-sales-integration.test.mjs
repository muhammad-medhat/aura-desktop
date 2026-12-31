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
  const root = mkdtempSync(join(tmpdir(), 'aura-checkout-'))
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
  return { file, open, db, auth, svc, sales }
}

// All workers must authorize against the same committed state before release.
// Do not depend on scheduler timing, sleeps or a particular winner.
async function compete(file, inputs) {
  const gate = new Int32Array(new SharedArrayBuffer(4))
  const workers = []
  try {
    const jobs = inputs.map((input, index) => {
      const username = index === 0 ? 'manager' : 'admin'
      const worker = new Worker(new URL('./sales-worker.mjs', import.meta.url), {
        workerData:{ file, username, password, gate, input }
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

test('two authenticated checkouts compete for the final fractional quantity',async t=>{
  const {file,db,sales}=await shop(t,'pro')
  const cart=ok(sales.addItem(empty,cord,'١٫٢٥٠')).cart
  const input=order(sales,cart,[card(100),cash(200)])
  const results=await compete(file,[input,input])
  assert.equal(results.filter(r=>r.ok).length,1)
  fails(results.find(r=>!r.ok),'INSUFFICIENT_STOCK')
  const receipt=ok(results.find(r=>r.ok))
  assert.equal(receipt.changeMinor,50)
  assert.deepEqual(stock(db),[2,0])
  assert.equal(db.prepare('SELECT count(*) n FROM sales').get().n,1)
  assert.equal(db.prepare('SELECT count(*) n FROM payments').get().n,2)
  assert.equal(db.prepare('SELECT paid_minor FROM sale_balances').get().paid_minor,250)
  assert.equal(db.prepare("SELECT value FROM settings WHERE key='invoice.sales_next'").get().value,'2')
  integrity(db)
})

test('concurrent credit and split sales preserve unique invoices, actors and balances after reopen',async t=>{
  const {file,db,sales,svc,open}=await shop(t,'pro')
  const cart=ok(sales.addItem({...empty,customerId:1},ring)).cart
  const replies=await compete(file,[order(sales,cart,[]),order(sales,cart,[card(300),cash(200)])])
  const receipts=replies.map(ok)
  assert.deepEqual(receipts.map(r=>r.invoiceNo).sort(),['INV-000001','INV-000002'])
  assert.deepEqual(receipts.map(r=>r.balanceMinor),[1250,750])
  assert.equal(ok(svc.getCustomerBalance(1)).owedMinor,2000)
  const fresh=open()
  assert.deepEqual(stock(fresh),[0,1250])
  assert.deepEqual(ledger(fresh),ledger(db))
  const rows=fresh.prepare(`SELECT u.username,s.user_id,m.user_id actor,m.quantity_change_scaled qty
    FROM sales s JOIN users u ON u.id=s.user_id JOIN sale_items i ON i.sale_id=s.id
    JOIN stock_movements m ON m.id=i.movement_id ORDER BY u.username`).all()
  assert.deepEqual(rows.map(r=>r.username),['admin','manager'])
  assert.ok(rows.every(r=>r.user_id===r.actor && r.qty===-1))
  assert.equal(fresh.prepare('SELECT count(*) n FROM payments p JOIN sales s ON p.sale_id=s.id WHERE p.user_id=s.user_id').get().n,2)
  integrity(fresh)
})

test('late payment failure restores every checkout table and the next attempt succeeds',async t=>{
  const {db,sales,open}=await shop(t)
  const first=ok(sales.addItem(empty,ring)).cart
  const mixed=ok(sales.addItem(first,cord,'0.500')).cart
  const input=order(sales,{...mixed,discountMinor:50},[card(300),cash(1100)])
  const before=ledger(db)
  db.exec(`CREATE TEMP TRIGGER reject_last AFTER INSERT ON payments WHEN NEW.method='cash'
    BEGIN SELECT RAISE(ABORT,'simulated failure'); END`)
  fails(sales.postSale(input),'FAILED')
  assert.deepEqual(ledger(open()),before)
  integrity(db)
  db.exec('DROP TRIGGER reject_last')
  const posted=ok(sales.postSale(input))
  assert.deepEqual([posted.invoiceNo,posted.paidMinor,posted.changeMinor],['INV-000001',1300,100])
  assert.deepEqual(stock(db),[1,750])
  assert.equal(db.prepare('SELECT sum(total_minor) n FROM sale_items').get().n,1300)
  integrity(db)
})

test('real sessions reject unauthorized credit, spoofed actors and locked checkout',async t=>{
  for(const edition of ['standard','pro']){
    const {db,sales,auth}=await shop(t,edition)
    const cart=ok(sales.addItem({...empty,customerId:1},ring)).cart
    const credit=order(sales,cart,[card(500)])
    const before=ledger(db)
    if(edition==='standard') fails(sales.postSale(credit),'FORBIDDEN')
    await auth.lock()
    fails(sales.postSale(credit),'FORBIDDEN')
    ok(await auth.logout())
    ok(await auth.login({username:'cashier',password}))
    fails(sales.postSale(credit),'FORBIDDEN')
    fails(sales.postSale({...credit,userId:1}),'INVALID_INPUT')
    fails(sales.postSale({...credit,discountMinor:10,expectedTotalMinor:1240}),'FORBIDDEN')
    assert.deepEqual(ledger(db),before)
    ok(sales.postSale({...credit,payments:[cash(1250)]}))
    integrity(db)
  }
})

test('a deferred foreign key failure at commit unwinds the entire checkout',async t=>{
  const {db,sales,open}=await shop(t,'pro')
  const input=order(sales,ok(sales.addItem({...empty,customerId:1},ring)).cart,[card(500)])
  const before=ledger(db)
  db.exec(`CREATE TABLE commit_probe(id INTEGER REFERENCES sales(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER reject_commit AFTER INSERT ON payments BEGIN
      INSERT INTO commit_probe VALUES(-1);
    END`)
  fails(sales.postSale(input),'FAILED')
  assert.equal(db.prepare('SELECT count(*) n FROM commit_probe').get().n,0)
  assert.deepEqual(ledger(open()),before)
  integrity(db)
  db.exec('DROP TRIGGER reject_commit')
  assert.equal(ok(sales.postSale(input)).balanceMinor,750)
})

test('a stale quote cannot override a price change or a stock deduction from another connection',async t=>{
  const {db,sales,open}=await shop(t)
  const cart=ok(sales.addItem(empty,ring,'2')).cart
  const input=order(sales,cart,[cash(2500)])
  const other=open()
  other.exec('UPDATE product_variants SET price_minor=1300 WHERE id=1')
  fails(sales.postSale(input),'PRICE_CHANGED')
  other.exec(`UPDATE product_variants SET price_minor=1250 WHERE id=1;
    INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled,notes)
      SELECT 1,id,'damage',-1,'broken' FROM users WHERE username='admin'`)
  const before=ledger(other)
  fails(sales.postSale(input),'INSUFFICIENT_STOCK')
  assert.deepEqual(ledger(db),before)
  integrity(db)
})
