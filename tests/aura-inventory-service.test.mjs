import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { runMigrations } from '../src/main/database/migrate.ts'
import { createAuthService } from '../src/main/services/authService.ts'
import { hashPassword } from '../src/main/services/passwordService.ts'
import { createPermissionService } from '../src/main/services/permissionService.ts'
import { createPolicy } from '../src/main/editionPolicy.ts'
import { createInventoryService } from '../src/main/services/inventoryService.ts'

const password = 'fixture-only inventory password'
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
  db.exec(`INSERT INTO products(id,name_en) VALUES(1,'Cord');
    INSERT INTO product_variants(id,product_id,unit_id,sku,cost_minor,price_minor)
    SELECT 1,1,id,'CORD',100,200 FROM units WHERE code='m'`)
  const auth = createAuthService(db)
  const policy = createPolicy(edition === 'standard', edition)
  assert.equal(policy.info.edition, edition)
  const permissions = createPermissionService(auth, policy)
  const service = createInventoryService(db, permissions)
  const login = async username => {
    const result = await auth.login({ username, password })
    assert.equal(result.ok, true)
    return result.state
  }
  t.after(() => { auth.dispose(); if (db.isOpen) db.close() })
  return { db, service, auth, policy, permissions, login }
}

const opening = { variantId: 1, quantityScaled: 1250, notes: 'Opening' }
const receipt = { variantId: 1, quantityScaled: 250, reason: 'Delivery' }
const count = { variantId: 1, countedQuantityScaled: 900, expectedLatestMovementId: null, reason: 'جرد' }
const history = { variantId: 1 }

function denyWrites(s) {
  error(s.recordOpening(opening))
  error(s.receiveStock(receipt))
  error(s.recordDamage(receipt))
  error(s.reconcileCount(count))
}
function denyAll(s) {
  error(s.listBalances())
  error(s.getHistory(history))
  error(s.recordDamage(null))
  denyWrites(s)
}
function empty(db) {
  assert.equal(db.prepare('SELECT count(*) n FROM stock_movements').get().n, 0)
}

for (const edition of ['standard', 'pro']) {
  for (const role of ['admin', 'manager', 'cashier']) {
    test(edition + ' inventory access for ' + role, async t => {
      const { db, service: s, login } = fixture(t, edition)
      await login(role)
      if (role === 'cashier') {
        denyAll(s)
        return empty(db)
      }
      assert.equal(ok(s.recordOpening(opening)).balance.quantityScaled, 1250)
      assert.equal(ok(s.receiveStock(receipt)).balance.quantityScaled, 1500)
      const damaged = ok(s.recordDamage({ ...receipt, reason: 'Cut' }))
      assert.equal(damaged.balance.quantityScaled, 1250)
      const request = { ...count, expectedLatestMovementId: damaged.movement.id }
      const adjusted = ok(s.reconcileCount(request))
      assert.equal(adjusted.movement.quantityChangeScaled, -350)
      error(s.reconcileCount(request), 'STALE_STOCK')
      assert.deepEqual(ok(s.listBalances({ search: 'CORD' })).items, [adjusted.balance])
      const entries = ok(s.getHistory(history)).items
      assert.equal(entries.length, 4)
      const id = db.prepare('SELECT id FROM users WHERE username=?').get(role).id
      assert.ok(entries.every(row => row.userId === id))
    })
  }
}

test('logged out, locked, unlocked and changed employee on the same service', async t => {
  const { db, auth, login, service: s } = fixture(t)
  denyAll(s)
  await login('admin')
  await auth.lock()
  denyAll(s)
  assert.equal((await auth.unlock(password)).ok, true)
  const first = ok(s.recordOpening(opening))
  await auth.logout()
  denyAll(s)
  await login('manager')
  const second = ok(s.receiveStock(receipt))
  assert.notEqual(first.movement.userId, second.movement.userId)
  db.exec("UPDATE users SET is_active=0 WHERE username='manager'")
  denyAll(s)
  assert.equal(db.prepare('SELECT count(*) n FROM stock_movements').get().n, 2)
})

test('mandatory password change denies every operation', async t => {
  const { db, login, service } = fixture(t)
  db.exec("UPDATE users SET must_change_password=1 WHERE username='manager'")
  assert.equal((await login('manager')).mustChangePassword, true)
  denyAll(service)
  empty(db)
})

test('edition switches gate the exact data returned by each command', async t => {
  const { db, auth, policy, login } = fixture(t)
  await login('admin')
  for (const feature of ['inventory', 'manualStock', 'lowStock']) {
    const features = { ...policy.info.features, [feature]: false }
    const limited = { ...policy, info: { ...policy.info, features } }
    const s = createInventoryService(db, createPermissionService(auth, limited))
    denyWrites(s)
    if (feature === 'inventory') denyAll(s)
    else {
      ok(s.getHistory(history))
      if (feature === 'lowStock') error(s.listBalances())
      else ok(s.listBalances())
    }
  }
  empty(db)
})

test('reject forged identity, unexpected arguments, accessors and malformed business inputs', async t => {
  const { db, login, service: s } = fixture(t)
  await login('manager')
  assert.ok(Object.isFrozen(s))
  assert.equal(s.getBalance, undefined)
  for (const key of ['userId','actorId','movementType','role','reauthorize','edition']) {
    error(s.receiveStock({ ...receipt, [key]: 1 }), 'INVALID_INPUT')
  }
  let accessed = false
  error(s.recordOpening({ ...opening, get notes() { accessed = true } }), 'INVALID_INPUT')
  assert.equal(accessed, false)
  error(s.listBalances({}, {}), 'INVALID_INPUT')
  error(s.getHistory(), 'INVALID_INPUT')
  error(s.receiveStock(receipt, { actorId: 1 }), 'INVALID_INPUT')
  error(s.listBalances(new Proxy({}, {})), 'INVALID_INPUT')
  error(s.listBalances({ limit: 101 }), 'INVALID_INPUT')
  error(s.recordDamage(receipt), 'INSUFFICIENT_STOCK')
  error(s.receiveStock({ ...receipt, quantityScaled: 1.5 }), 'INVALID_QUANTITY')
  error(s.reconcileCount({ ...count, reason: ' ' }), 'REASON_REQUIRED')
  empty(db)
})

test('session lock under the write lock preserves the audit entry and blocks posting', async t => {
  const { db, auth, login, permissions } = fixture(t)
  await login('admin')
  const s = createInventoryService(db, {
    requirePermission(key) {
      if (db.isTransaction) auth.systemLock()
      return permissions.requirePermission(key)
    }
  })
  error(s.recordOpening(opening))
  assert.equal(db.isTransaction, false)
  assert.equal(db.prepare("SELECT count(*) n FROM security_audit WHERE action='lockSystem'").get().n, 1)
  empty(db)
})

test('replacement session with the same ID cannot receive pending reads or post writes', async t => {
  const { db, login, permissions } = fixture(t)
  await login('admin')
  for (const method of ['listBalances','getHistory','receiveStock']) {
    let checks = 0
    const s = createInventoryService(db, {
      requirePermission(key) {
        const actor = permissions.requirePermission(key)
        if (key === 'inventory.view') checks++
        return db.isTransaction || checks >= 3 ? { ...actor } : actor
      }
    })
    error(method === 'listBalances' ? s.listBalances() : s[method](method === 'getHistory' ? history : receipt))
    assert.equal(checks, 3)
  }
  empty(db)
})
