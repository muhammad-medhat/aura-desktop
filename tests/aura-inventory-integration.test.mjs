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

async function shop(t, edition = 'standard') {
  const root = mkdtempSync(join(tmpdir(), 'aura-inventory-'))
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
  db.exec(`INSERT INTO products(id,name_en) VALUES(1,'Ring');
    INSERT INTO product_variants(id,product_id,unit_id,sku,cost_minor,price_minor)
    SELECT 1,1,id,'RG-1',500,1250 FROM units WHERE code='pcs'`)
  const auth = createAuthService(db)
  sessions.push(auth)
  const state = await auth.login({ username:'admin', password })
  assert.equal(state.ok, true)
  const policy = createPolicy(edition === 'standard', edition)
  assert.equal(policy.info.edition, edition)
  const svc = createInventoryService(db, createPermissionService(auth, policy))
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
      const worker = new Worker(new URL('./inventory-worker.mjs', import.meta.url), {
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

const opening = { variantId:1, quantityScaled:10, notes:'Initial count' }
const receipt = { variantId:1, quantityScaled:3, reason:'Delivery' }
const damage = { variantId:1, quantityScaled:8, reason:'Broken' }
const count = { variantId:1, countedQuantityScaled:6, reason:'جرد فعلي' }
const ledger = db => db.prepare('SELECT * FROM stock_movements ORDER BY id').all()
function verify(db, total, length) {
  integrity(db)
  const rows = ledger(db)
  assert.equal(rows.length, length)
  let balance = 0
  for (const row of rows) {
    balance += row.quantity_change_scaled
    assert.ok(balance >= 0)
  }
  assert.equal(balance, total)
  assert.equal(db.prepare('SELECT quantity_scaled q FROM inventory_balances WHERE variant_id=1').get().q, total)
}

for (const [method, input, conflict, total] of [
  ['recordOpening', opening, 'OPENING_NOT_FIRST', 10],
  ['receiveStock', receipt, null, 16],
  ['recordDamage', damage, 'INSUFFICIENT_STOCK', 2],
  ['reconcileCount', count, 'STALE_STOCK', 6]
]) {
  test('two authenticated writers race on ' + method, async t => {
    const { db, file, svc } = await shop(t)
    const initial = method === 'recordOpening' ? null : ok(svc.recordOpening(opening))
    const request = method === 'reconcileCount'
      ? { ...input, expectedLatestMovementId:initial.movement.id } : input
    const results = await compete(file, method, [request, request])
    const successes = results.filter(r => r.ok)
    assert.deepEqual(results.filter(r => !r.ok).map(r => r.code), conflict ? [conflict] : [])
    const ids = ledger(db).map(row => row.id)
    results.forEach((r, i) => {
      if (!r.ok) return
      assert.ok(ids.includes(r.data.movement.id))
      assert.equal(r.data.movement.userId, db.prepare('SELECT id FROM users WHERE username=?')
        .get(i === 0 ? 'manager' : 'admin').id)
    })
    if (!conflict) assert.deepEqual(successes.map(r => r.data.balance.quantityScaled).sort((a,b) => a-b), [13,16])
    verify(db, total, Number(Boolean(initial)) + successes.length)
  })
}

test('live role revocation after preflight prevents stock posting', async t => {
  const { db, file } = await shop(t)
  const [result] = await compete(file, 'receiveStock', [receipt], () => {
    db.exec("UPDATE users SET role_id=(SELECT id FROM roles WHERE code='cashier') WHERE username='manager'")
  })
  fails(result, 'FORBIDDEN')
  verify(db, 0, 0)
})

test('late insert failures roll back all four commands and release the writer lock', async t => {
  const { db, svc, open } = await shop(t)
  const other = open()
  const inject = () => db.exec(`CREATE TEMP TRIGGER late AFTER INSERT ON stock_movements
    BEGIN SELECT RAISE(FAIL,'internal failure'); END`)
  inject()
  fails(svc.recordOpening(opening), 'FAILED')
  verify(other, 0, 0)
  db.exec('DROP TRIGGER late')
  const expectedLatestMovementId = ok(svc.recordOpening(opening)).movement.id
  const before = ledger(db)
  inject()
  for (const [method, request] of [['receiveStock',receipt], ['recordDamage',damage],
    ['reconcileCount',{ ...count, expectedLatestMovementId }]]) {
    fails(svc[method](request), 'FAILED')
    assert.equal(db.isTransaction, false)
    other.exec('BEGIN IMMEDIATE; ROLLBACK')
    assert.deepEqual(ledger(other), before)
    verify(other, 10, 1)
  }
  db.exec('DROP TRIGGER late')
  ok(svc.receiveStock(receipt))
  verify(other, 13, 2)
})

for (const edition of ['standard','pro']) {
  test(edition + ' feature revocation under lock blocks changes and preserves history', async t => {
    const { db, svc, auth, policy } = await shop(t, edition)
    ok(svc.recordOpening(opening))
    const before = ledger(db)
    for (const feature of ['inventory','lowStock','manualStock']) {
      const features = { ...policy.info.features }
      const permissions = createPermissionService(auth, { ...policy, info:{ ...policy.info, features } })
      const limited = createInventoryService(db, {
        requirePermission(key) {
          if (db.isTransaction) features[feature] = false
          return permissions.requirePermission(key)
        }
      })
      fails(limited.receiveStock(receipt), 'FORBIDDEN')
      assert.equal(features[feature], false)
      if (feature !== 'manualStock') fails(limited.listBalances(), 'FORBIDDEN')
      if (feature === 'inventory') fails(limited.getHistory({variantId:1}), 'FORBIDDEN')
      assert.deepEqual(ledger(db), before)
      verify(db, 10, 1)
    }
  })
}

test('invoice links and paginated history survive adjustments, archival and reopen', async t => {
  const { db, svc, userId, auth, open } = await shop(t, 'pro')
  const id = 1
  ok(svc.recordOpening(opening))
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
  const invoices = connection => ['sales','sale_items','purchases','purchase_items']
    .map(table => connection.prepare('SELECT * FROM ' + table).all())
  const original = invoices(db)
  const prior = ledger(db)
  const page = ok(svc.getHistory({ variantId:1, limit:2 }))
  assert.equal(page.more, true)
  ok(svc.receiveStock(receipt))
  const damaged = ok(svc.recordDamage(damage))
  assert.equal(damaged.balance.quantityScaled, 5)
  ok(svc.reconcileCount({ ...count, countedQuantityScaled:0, expectedLatestMovementId:damaged.movement.id }))
  const older = ok(svc.getHistory({ variantId:1, limit:2, beforeId:page.items.at(-1).id }))
  assert.deepEqual([...page.items,...older.items].map(m => m.id), prior.map(m => m.id).reverse())
  assert.equal(older.more, false)
  assert.throws(() => db.exec('DELETE FROM stock_movements WHERE id=1'), /correction/)
  assert.throws(() => db.exec("UPDATE stock_movements SET notes='edit' WHERE id=1"), /correction/)
  db.exec('UPDATE product_variants SET is_active=0 WHERE id=1')
  fails(svc.receiveStock(receipt), 'INACTIVE')
  const all = ok(svc.getHistory({variantId:1})).items
  assert.deepEqual(all.map(m => m.movementType), ['adjustment','damage','adjustment','sale','purchase','opening'])
  const saved = ledger(db)
  assert.deepEqual(saved.slice(0, prior.length), prior)
  await auth.logout()
  db.close()
  const reopened = open()
  assert.deepEqual(invoices(reopened), original)
  assert.deepEqual(ledger(reopened), saved)
  verify(reopened, 0, 6)
})
