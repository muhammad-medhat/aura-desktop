import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync, backup } from 'node:sqlite'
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
import { createCatalogService } from '../src/main/services/catalogService.ts'
import { formatUnitQuantity, parseUnitQuantity } from '../src/shared/unitQuantity.ts'

const password = randomUUID()
const hash = await hashPassword(password)
const category = { mode:'create', values:{ nameEn:'Bracelets', nameAr:'أساور' } }
const unit = { mode:'create', values:{ nameEn:'Roll', nameAr:'بكرة', code:'RL', decimalPlaces:3 } }
const edit = (expected, nameEn) => ({ mode:'edit', expected, values:{ nameEn, nameAr:expected.nameAr } })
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
  const root = mkdtempSync(join(tmpdir(), 'aura-catalog-'))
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
    SELECT id,code,code,? FROM roles WHERE code IN ('admin','manager')`).run(hash)
  const auth = createAuthService(db)
  sessions.push(auth)
  const state = await auth.login({ username:'admin', password })
  assert.equal(state.ok, true)
  const policy = createPolicy(edition === 'standard', edition)
  assert.equal(policy.info.edition, edition)
  const svc = createCatalogService(db, createPermissionService(auth, policy))
  return { root, file, open, db, auth, svc, userId:state.state.user.id }
}

// All workers must authorize against the same committed state before release.
// Do not depend on scheduler timing, sleeps or a particular winner.
async function compete(file, method, inputs, beforeRelease = () => {}) {
  const gate = new Int32Array(new SharedArrayBuffer(4))
  const workers = []
  try {
    const jobs = inputs.map((input, index) => {
      const username = index === 0 ? 'manager' : 'admin'
      const worker = new Worker(new URL('./catalog-worker.mjs', import.meta.url), {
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
      if (method === 'saveProduct' || method === 'setProductActive') {
        const lock = checks.indexOf(true)
        assert.ok(lock > 0 && checks.slice(lock).every(Boolean), 'Expected preflight and locked product checks')
      } else assert.deepEqual(checks, [false, true], 'Expected authorization before and under the write lock')
      return result
    })
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()))
  }
}

function attach({ db, userId }, c, u) {
  const product = db.prepare("INSERT INTO products(category_id,name_en) VALUES (?,'Cord')").run(c.id)
  const variant = db.prepare(`INSERT INTO product_variants(product_id,unit_id,sku,cost_minor,price_minor)
    VALUES (?,?,'CORD-1',100,250)`).run(product.lastInsertRowid, u.id)
  const movement = db.prepare(`INSERT INTO stock_movements
    (variant_id,user_id,movement_type,quantity_change_scaled,notes) VALUES (?,?,?,?,?)`)
  movement.run(variant.lastInsertRowid,userId,'opening',parseUnitQuantity('١٫٢٥٠',u.decimalPlaces),null)
  movement.run(variant.lastInsertRowid,userId,'damage',-5,'Test damage')
}

for (const edition of ['standard','pro']) {
  test(edition + ' catalog preserves stock, names and links through live backup and reopen', async t => {
    const ctx = await shop(t, edition)
    const { db, svc, root, open, auth } = ctx
    const c = ok(svc.saveCategory(category))
    const u = ok(svc.saveUnit(unit))
    attach(ctx, c, u)
    fails(svc.setCategoryActive({ id:c.id, active:false }), 'IN_USE')
    fails(svc.setUnitActive({ id:u.id, active:false }), 'IN_USE')
    ok(svc.saveCategory(edit(c,'Bands')))
    ok(svc.saveUnit(edit(u,'Reel')))
    const copy = join(root, 'copy.db')
    await backup(db, copy)
    const modified = ok(svc.saveCategory(edit(ok(svc.getCategory(c.id)),'Later')))
    assert.equal(modified.id, c.id)
    auth.dispose()
    db.close()
    for (const [connection, name] of [[open(copy),'Bands'],[open(),'Later']]) {
      integrity(connection)
      const row = connection.prepare(`SELECT c.name_ar ar,c.name_en en,u.name_en unit,u.code,
        b.quantity_scaled qty,b.decimal_places places FROM products p
        JOIN categories c ON p.category_id=c.id JOIN product_variants v ON p.id=v.product_id
        JOIN units u ON u.id=v.unit_id JOIN inventory_balances b ON b.variant_id=v.id
        WHERE c.id=? AND u.id=?`).get(c.id,u.id)
      assert.deepEqual([row.ar,row.en,row.unit,row.code],['أساور',name,'Reel','RL'])
      assert.equal(formatUnitQuantity(row.qty,row.places),'1.245')
      assert.equal(connection.prepare('SELECT count(*) n FROM stock_movements').get().n,2)
    }
  })
}

for (const [method, input, table, conflict] of [
  ['saveCategory',category,'categories','DUPLICATE_NAME'],
  ['saveUnit',unit,'units','DUPLICATE_UNIT_CODE']
]) {
  test(method + ' concurrent creates commit exactly once', async t => {
    const { db, file } = await shop(t)
    const count = () => db.prepare('SELECT count(*) n FROM ' + table).get().n
    const initial = count()
    const second = structuredClone(input)
    if (table === 'units') second.values.code = 'rl'
    else second.values = { nameAr:null, nameEn:'BRACELETS' }
    const replies = await compete(file,method,[input,second])
    assert.equal(replies.filter(r => r.ok).length,1)
    fails(replies.find(r => !r.ok),conflict)
    assert.equal(count(),initial+1)
    integrity(db)
  })
  test(method + ' concurrent edits preserve the winner and reject the stale snapshot', async t => {
    const { db, file, svc } = await shop(t)
    const old = ok(svc[method](input))
    const replies = await compete(file,method,[edit(old,'First'),edit(old,'Second')])
    assert.equal(replies.filter(r => r.ok).length,1)
    fails(replies.find(r => !r.ok),'STALE_RECORD')
    const fresh = table === 'units' ? svc.getUnit(old.id) : svc.getCategory(old.id)
    assert.deepEqual(ok(fresh),ok(replies.find(r => r.ok)))
    integrity(db)
  })
}

test('manager disabled by another connection after authorization cannot commit', async t => {
  const { db, file, svc } = await shop(t)
  const [reply] = await compete(file,'saveCategory',[category],() => {
    assert.equal(db.prepare("UPDATE users SET is_active=0 WHERE username='manager'").run().changes,1)
  })
  fails(reply,'FORBIDDEN')
  assert.deepEqual(ok(svc.listCategories()).items,[])
  assert.equal(db.prepare("SELECT count(*) n FROM security_audit WHERE action='ended' AND actor_name='manager'").get().n,1)
  integrity(db)
})

test('a competing active variant and category link block deactivation after authorization', async t => {
  const ctx = await shop(t)
  const { db, file, svc } = ctx
  const c = ok(svc.saveCategory(category))
  const u = ok(svc.saveUnit(unit))
  const [reply] = await compete(file,'setCategoryActive',[{ id:c.id, active:false }],() => attach(ctx,c,u))
  fails(reply,'IN_USE')
  fails(svc.setUnitActive({ id:u.id, active:false }),'IN_USE')
  assert.deepEqual(ok(svc.getCategory(c.id)),c)
  assert.deepEqual(ok(svc.getUnit(u.id)),u)
  integrity(db)
})

test('WAL reader sees only committed values and busy writes can be retried after rollback', async t => {
  const { db, open, svc } = await shop(t)
  const other = open()
  const c = ok(svc.saveCategory(category))
  db.exec('PRAGMA busy_timeout=0')
  other.exec("BEGIN IMMEDIATE; UPDATE categories SET name_en='Pending'")
  assert.deepEqual(ok(svc.getCategory(c.id)),c)
  fails(svc.saveCategory(edit(c,'Released')), 'BUSY')
  fails(svc.saveUnit(unit),'BUSY')
  assert.equal(db.isTransaction,false)
  assert.equal(other.isTransaction,true)
  other.exec('ROLLBACK')
  assert.equal(ok(svc.saveCategory(edit(c,'Released'))).nameEn,'Released')
  assert.equal(ok(svc.saveUnit(unit)).code,'RL')
  integrity(db)
})

test('late trigger failure rolls back activation and all side effects, then permits retry', async t => {
  const { db, svc } = await shop(t)
  const c = ok(svc.saveCategory(category))
  const u = ok(svc.saveUnit(unit))
  db.exec(`CREATE TEMP TRIGGER late_failure AFTER UPDATE ON units BEGIN
    UPDATE categories SET is_active=0;
    SELECT RAISE(FAIL,'internal details');
  END`)
  fails(svc.setUnitActive({ id:u.id,active:false }),'FAILED')
  assert.deepEqual(ok(svc.getUnit(u.id)),u)
  assert.deepEqual(ok(svc.getCategory(c.id)),c)
  db.exec('DROP TRIGGER late_failure')
  assert.equal(ok(svc.setUnitActive({ id:u.id,active:false })).active,false)
  integrity(db)
})

// Product flows use the real authentication, edition policy and on-disk WAL database.
function draft(svc, opening = 3, code = 'pcs') {
  const unitId = ok(svc.getUnitByCode(code)).id
  return { mode:'create', values:{ nameAr:null, nameEn:'Ring', kind:'simple', categoryId:null,
    variants:[{ nameAr:null, nameEn:null, sku:'RG-1', barcode:'00123', unitId,
      costMinor:500, priceMinor:1250, openingQuantityScaled:opening, lowStockThresholdScaled:1 }] } }
}
function revise(expected, priceMinor) {
  const {id,barcode,lowStockThresholdScaled} = expected.variants[0]
  return {mode:'edit',expected,values:{nameAr:null,nameEn:'New Ring',kind:'simple',categoryId:null,
    variants:[{id,nameAr:null,nameEn:null,sku:'RG-2',barcode,costMinor:600,priceMinor,lowStockThresholdScaled}]}}
}
const scan = {mode:'barcode',barcode:'00123'}
function history(db) {
  return ['sales','sale_items','purchases','purchase_items','stock_movements'].map(table =>
    db.prepare('SELECT * FROM '+table+' ORDER BY id').all())
}

for (const [key, conflict] of [['sku','DUPLICATE_SKU'],['barcode','DUPLICATE_BARCODE']]) {
  test('two logins race to register one '+key+' and only one opening posts', async t => {
    const {db,svc,file} = await shop(t)
    const first = draft(svc), second = draft(svc)
    Object.assign(second.values.variants[0],key === 'sku' ?
      {sku:'rg-1',barcode:'00999'} : {sku:'OTHER'})
    const replies = await compete(file,'saveProduct',[first,second])
    assert.equal(replies.filter(r => r.ok).length,1)
    fails(replies.find(r => !r.ok),conflict)
    assert.equal(ok(svc.listProducts()).items.length,1)
    const winner = replies.findIndex(r => r.ok)
    const rows = db.prepare(`SELECT username,quantity_change_scaled FROM stock_movements
      JOIN users ON users.id=user_id`).all()
    assert.deepEqual(rows.map(r => [r.username,r.quantity_change_scaled]),[[winner ? 'admin' : 'manager',3]])
    integrity(db)
  })
}

test('competing edits preserve the winner and checkout sees its committed price',async t => {
  const {db,svc,file} = await shop(t)
  const p = ok(svc.saveProduct(draft(svc)))
  const before = history(db)
  const results = await compete(file,'saveProduct',[revise(p,1600),revise(p,1700)])
  fails(results.find(r => !r.ok),'STALE_RECORD')
  const winner = ok(results.find(r => r.ok))
  assert.deepEqual(ok(svc.getProduct(p.id)),winner)
  assert.equal(ok(svc.lookup(scan)).items[0].priceMinor,winner.variants[0].priceMinor)
  assert.deepEqual(history(db),before)
  integrity(db)
})

test('fractional receipt committed during archive prevents hiding a positive balance',async t => {
  const {db,svc,file,userId} = await shop(t)
  const p = ok(svc.saveProduct(draft(svc,0,'m')))
  const id = p.variants[0].id
  const [r] = await compete(file,'setProductActive',[{id:p.id,active:false}],() => {
    db.prepare(`INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled,notes)
      VALUES(?,?,'adjustment',1,'0.001 m')`).run(id,userId)
  })
  fails(r,'NONZERO_STOCK')
  assert.equal(ok(svc.getInventoryBalance(id)).quantityScaled,1)
  assert.equal(ok(svc.lookup(scan)).items[0].available,true)
  integrity(db)
})

test('purchase and sale snapshots survive edits, archive, reopen and historical return',async t => {
  const {db,svc,userId,open,auth} = await shop(t,'pro')
  const p = ok(svc.saveProduct(draft(svc,0)))
  const id = p.variants[0].id
  // Fixture invoices use the same ledger links and triggers as actual postings.
  db.exec('BEGIN IMMEDIATE')
  try {
    db.exec("INSERT INTO suppliers(name) VALUES('Vendor')")
    db.prepare("INSERT INTO purchases(invoice_no,supplier_id,supplier_name,user_id) VALUES('P1',1,'Vendor',?)").run(userId)
    const move = db.prepare('INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled) VALUES(?,?,?,?)')
    const receipt = move.run(id,userId,'purchase',2)
    db.prepare(`INSERT INTO purchase_items(purchase_id,variant_id,movement_id,sku,item_name,unit_code,quantity_scaled,unit_cost_minor,gross_minor)
      VALUES(1,?,?,'RG-1','Ring','pcs',2,500,1000)`).run(id,receipt.lastInsertRowid)
    db.prepare("INSERT INTO sales(invoice_no,user_id) VALUES('S1',?)").run(userId)
    const sale = move.run(id,userId,'sale',-2)
    db.prepare(`INSERT INTO sale_items(sale_id,variant_id,movement_id,sku,item_name,unit_code,quantity_scaled,unit_price_minor,unit_cost_minor,gross_minor)
      VALUES(1,?,?,'RG-1','Ring','pcs',2,1250,500,2500)`).run(id,sale.lastInsertRowid)
    db.exec('COMMIT')
  } catch (e) { if (db.isTransaction) db.exec('ROLLBACK'); throw e }
  const before = history(db)
  ok(svc.saveProduct(revise(p,1800)))
  ok(svc.setProductActive({id:p.id,active:false}))
  assert.deepEqual(ok(svc.lookup(scan)).items,[])
  ok(svc.setProductActive({id:p.id,active:true}))
  assert.equal(ok(svc.lookup(scan)).items[0].priceMinor,1800)
  await auth.logout()
  auth.dispose()
  db.close()
  const other = open()
  assert.deepEqual(history(other),before)
  assert.equal(other.prepare('SELECT sku FROM product_variants').get().sku,'RG-2')
  other.exec('BEGIN IMMEDIATE')
  try {
    const m = other.prepare(`INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled)
      VALUES(?,?,'customer_return',1)`).run(id,userId)
    other.prepare(`INSERT INTO sale_items(sale_id,variant_id,movement_id,original_item_id,sku,item_name,unit_code,quantity_scaled,unit_price_minor,unit_cost_minor,gross_minor)
      VALUES(1,?,?,1,'RG-1','Ring','pcs',1,1250,500,1250)`).run(id,m.lastInsertRowid)
    other.exec('COMMIT')
  } catch (e) { if (other.isTransaction) other.exec('ROLLBACK'); throw e }
  assert.equal(other.prepare('SELECT net_minor FROM sale_balances').get().net_minor,1250)
  assert.equal(other.prepare('SELECT net_minor FROM purchase_balances').get().net_minor,1000)
  assert.equal(other.prepare('SELECT quantity_scaled FROM inventory_balances').get().quantity_scaled,1)
  integrity(other)
})

test('late ledger failure rolls back all variants and permits exactly one clean retry',async t => {
  const {db,svc} = await shop(t)
  const input = draft(svc,1250,'m')
  input.values.kind = 'variable'
  const [a] = input.values.variants
  a.nameEn = 'Gold'
  input.values.variants.push({...a,nameEn:'Silver',sku:'S',barcode:'002',openingQuantityScaled:250})
  db.exec(`CREATE TEMP TRIGGER fail_second AFTER INSERT ON stock_movements
    WHEN NEW.quantity_change_scaled=250 BEGIN SELECT RAISE(FAIL,'private failure'); END`)
  fails(svc.saveProduct(input),'FAILED')
  for (const table of ['products','product_variants','stock_movements']) {
    assert.equal(db.prepare('SELECT count(*) n FROM '+table).get().n,0)
  }
  db.exec('DROP TRIGGER fail_second')
  const p = ok(svc.saveProduct(input))
  assert.deepEqual(p.variants.map(v => ok(svc.getInventoryBalance(v.id)).quantityScaled),[1250,250])
  assert.equal(db.prepare('SELECT count(*) n FROM stock_movements').get().n,2)
  integrity(db)
})

for (const edition of ['standard','pro']) {
  test(edition+' cashier sees committed public fields only and loses access on external revocation',async t => {
    const {db,open,svc,auth} = await shop(t,edition)
    const p = ok(svc.saveProduct(draft(svc)))
    const before = history(db)
    const other = open()
    db.prepare(`INSERT INTO users(role_id,username,display_name,password_hash)
      SELECT id,code,code,? FROM roles WHERE code='cashier'`).run(hash)
    await auth.logout()
    assert.equal((await auth.login({username:'cashier',password})).ok,true)
    other.exec("BEGIN IMMEDIATE; UPDATE product_variants SET price_minor=9876, is_active=0")
    try {
      for (const q of [scan,{mode:'sku',sku:'rg-1'},{mode:'search',search:'ring'}]) {
        assert.deepEqual(ok(svc.lookup(q)),{items:[{
          variantId:p.variants[0].id,productName:{nameAr:null,nameEn:'Ring'},
          variantName:{nameAr:null,nameEn:null},sku:'RG-1',barcode:'00123',priceMinor:1250,
          unit:{code:'pcs',nameAr:'قطعة',nameEn:'Piece',decimalPlaces:0},available:true
        }],more:false})
      }
    } finally { other.exec('ROLLBACK') }
    fails(svc.lookup({...scan,includeCost:true}),'INVALID_INPUT')
    fails(svc.lookup({...scan,barcode:"00123' OR 1=1 --",actorId:1}),'INVALID_INPUT')
    assert.deepEqual(ok(svc.lookup({mode:'search',search:"' OR 1=1 --"})).items,[])
    fails(svc.saveProduct(revise(p,1)),'FORBIDDEN')
    fails(svc.getInventoryBalance(p.variants[0].id),'FORBIDDEN')
    fails(svc.getProduct(p.id),'FORBIDDEN')
    other.exec("UPDATE users SET is_active=0 WHERE username='cashier'")
    fails(svc.lookup(scan),'FORBIDDEN')
    assert.equal(auth.getStateForAuthorization().status,'signedOut')
    assert.deepEqual(history(db),before)
    assert.equal(db.prepare('SELECT price_minor FROM product_variants').get().price_minor,1250)
    integrity(db)
  })
}
