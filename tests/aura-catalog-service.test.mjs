import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { runMigrations } from '../src/main/database/migrate.ts'
import { createAuthService } from '../src/main/services/authService.ts'
import { hashPassword } from '../src/main/services/passwordService.ts'
import { createPermissionService } from '../src/main/services/permissionService.ts'
import { createPolicy } from '../src/main/editionPolicy.ts'
import { createCatalogService } from '../src/main/services/catalogService.ts'

const password = 'fixture-only catalog password'
const hash = await hashPassword(password)
const category = { mode: 'create', values: { nameAr: 'ساعات', nameEn: 'Watches' } }
const unit = { mode: 'create', values: { nameAr: 'صندوق', nameEn: 'Box', code: 'BX', decimalPlaces: 2 } }
const labels = { nameAr: 'علبة', nameEn: 'Package' }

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
  const service = createCatalogService(db, permissions)
  const login = async username => {
    const result = await auth.login({ username, password })
    assert.equal(result.ok, true)
    return result.state
  }
  t.after(() => { auth.dispose(); if (db.isOpen) db.close() })
  return { db, service, auth, policy, permissions, login }
}

function snapshot(db) {
  return ['categories', 'units'].map(table => db.prepare('SELECT * FROM ' + table + ' ORDER BY id').all())
}
function denyAll(db, service) {
  const before = snapshot(db)
  error(service.listCategories())
  error(service.getCategory(1))
  error(service.saveCategory(category))
  error(service.setCategoryActive({ id: 1, active: false }))
  error(service.getUnit(1))
  error(service.getUnitByCode('pcs'))
  error(service.listUnits())
  error(service.saveUnit(unit))
  error(service.setUnitActive({ id: 2, active: false }))
  error(service.saveUnit(null))
  assert.deepEqual(snapshot(db), before)
}

for (const edition of ['standard', 'pro']) {
  for (const role of ['admin', 'manager', 'cashier']) {
    test(edition + ' / ' + role + ' permission matrix on all catalog methods', async t => {
      const { db, service: s, login } = fixture(t, edition)
      await login(role)
      if (role === 'cashier') return denyAll(db, s)
      const a = ok(s.saveCategory(category))
      const b = ok(s.saveUnit(unit))
      assert.deepEqual(ok(s.getCategory(a.id)), a)
      assert.deepEqual(ok(s.getUnit(b.id)), b)
      assert.deepEqual(ok(s.getUnitByCode('bx')), b)
      assert.deepEqual(ok(s.listCategories({ search: 'ساع' })).items, [a])
      assert.deepEqual(ok(s.listUnits({ search: 'BOX' })).items, [b])
      const c = ok(s.saveCategory({ mode: 'edit', expected: a, values: { nameAr: 'ساعات يد', nameEn: null } }))
      assert.equal(c.nameEn, null)
      const u = ok(s.saveUnit({ mode: 'edit', expected: b, values: labels }))
      assert.equal(u.decimalPlaces, 2)
      for (const active of [false, true]) {
        assert.equal(ok(s.setCategoryActive({ id: a.id, active })).active, active)
        assert.equal(ok(s.setUnitActive({ id: b.id, active })).active, active)
      }
    })
  }
}

test('signed out, locked, unlocked and logged out on one service instance', async t => {
  const { db, service, auth, login } = fixture(t)
  denyAll(db, service)
  await login('admin')
  await auth.lock()
  denyAll(db, service)
  assert.equal((await auth.unlock(password)).ok, true)
  ok(service.saveCategory(category))
  await auth.logout()
  denyAll(db, service)
})

test('mandatory password change prevents all catalog operations', async t => {
  const { db, service, login } = fixture(t)
  db.exec("UPDATE users SET must_change_password=1 WHERE username='manager'")
  assert.equal((await login('manager')).mustChangePassword, true)
  denyAll(db, service)
})

for (const [reason, change] of [
  ['disabled', 'is_active=0'],
  ['downgraded', "role_id=(SELECT id FROM roles WHERE code='cashier')"],
  ['password reset', 'must_change_password=1']
]) {
  test('live session invalidated when account is ' + reason, async t => {
    const { db, service, auth, login } = fixture(t)
    await login('manager')
    ok(service.listUnits())
    db.exec("UPDATE users SET " + change + " WHERE username='manager'")
    denyAll(db, service)
    assert.equal(auth.getStateForAuthorization().status, 'signedOut')
  })
}

test('category and unit feature flags are enforced independently, even for an administrator', async t => {
  const { db, login, auth, policy } = fixture(t, 'pro')
  await login('admin')
  for (const feature of ['categories', 'units']) {
    const features = { ...policy.info.features, [feature]: false }
    const limited = { ...policy, info: { ...policy.info, features } }
    const s = createCatalogService(db, createPermissionService(auth, limited))
    const before = snapshot(db)
    if (feature === 'categories') {
      error(s.listCategories())
      error(s.saveCategory(category))
      error(s.setCategoryActive({ id: 1, active: false }))
      ok(s.listUnits())
    } else {
      error(s.getUnitByCode('kg'))
      error(s.listUnits())
      error(s.saveUnit(unit))
      error(s.setUnitActive({ id: 2, active: false }))
      ok(s.listCategories())
    }
    assert.deepEqual(snapshot(db), before)
  }
})

test('malformed or forged payloads cannot change data or select permission keys', async t => {
  const { service: s, db, login } = fixture(t)
  await login('admin')
  const before = snapshot(db)
  const invalid = result => error(result, 'INVALID_INPUT')
  invalid(s.saveCategory({ ...category, role: 'admin' }))
  invalid(s.saveUnit({ ...unit, edition: 'pro' }))
  invalid(s.setUnitActive({ id: 2, active: false, userId: 3 }))
  invalid(s.listUnits({ permission: 'products.lookup' }))
  invalid(s.listCategories({}, {}))
  invalid(s.saveCategory(category, 'units.manage'))
  invalid(s.saveCategory({ mode: 'create', values: { nameAr: ' ', nameEn: null } }))
  invalid(s.saveCategory({ mode: 'create', values: { nameAr: '\u200b', nameEn: null } }))
  invalid(s.saveUnit({ mode: 'create', values: { ...unit.values, nameEn: 'A\u202eB' } }))
  invalid(s.saveUnit({ mode: 'create', values: { ...unit.values, code: 'a b' } }))
  invalid(s.saveUnit({ mode: 'create', values: { ...unit.values, nameAr: null } }))
  invalid(s.saveCategory({ ...category, values: { ...category.values, active: true } }))
  const trap = { get mode() { assert.fail('getter must not run') }, values: category.values }
  invalid(s.saveCategory(trap))
  assert.deepEqual(snapshot(db), before)
})

test('duplicates, stale edits, fixed precision and protected references keep public error codes', async t => {
  const { service: s, db, login } = fixture(t)
  await login('manager')
  const a = ok(s.saveCategory(category))
  const b = ok(s.saveUnit(unit))
  ok(s.saveCategory({ mode: 'edit', expected: a, values: { nameAr: null, nameEn: 'Watches' } }))
  ok(s.saveUnit({ mode: 'edit', expected: b, values: labels }))
  db.prepare("INSERT INTO products(name_en, category_id) VALUES ('Watch', ?)").run(a.id)
  const before = snapshot(db)
  error(s.saveCategory(category), 'DUPLICATE_NAME')
  error(s.saveUnit(unit), 'DUPLICATE_UNIT_CODE')
  error(s.saveCategory({ mode: 'edit', expected: a, values: labels }), 'STALE_RECORD')
  error(s.saveUnit({ mode: 'edit', expected: b, values: labels }), 'STALE_RECORD')
  error(s.saveUnit({ mode: 'edit', expected: b, values: { ...labels, decimalPlaces: 3 } }), 'INVALID_PRECISION')
  error(s.setCategoryActive({ id: a.id, active: false }), 'IN_USE')
  error(s.setUnitActive({ id: ok(s.getUnitByCode('pcs')).id, active: false }), 'IN_USE')
  error(s.getCategory(9999), 'NOT_FOUND')
  assert.deepEqual(snapshot(db), before)
})

test('revocation under the SQLite write lock preserves the lock audit, never the catalog mutation', async t => {
  const { db, auth, permissions, login } = fixture(t)
  await login('admin')
  const before = snapshot(db)
  const s = createCatalogService(db, {
    requirePermission(key) {
      if (db.isTransaction) auth.systemLock()
      return permissions.requirePermission(key)
    }
  })
  error(s.saveUnit(unit))
  assert.equal(auth.getStateForAuthorization().status, 'locked')
  assert.equal(db.isTransaction, false)
  assert.equal(db.prepare("SELECT count(*) n FROM security_audit WHERE action='lockSystem'").get().n, 1)
  assert.deepEqual(snapshot(db), before)
})

test('a different session cannot inherit an in-flight read or write', t => {
  const { db } = fixture(t)
  const s = createCatalogService(db, { requirePermission: () => ({ id: 1, role: 'admin' }) })
  const before = snapshot(db)
  error(s.getUnit(1))
  error(s.listCategories())
  error(s.saveCategory(category))
  error(s.saveUnit(unit))
  error(s.setUnitActive({ id: 2, active: false }))
  assert.deepEqual(snapshot(db), before)
  assert.equal(db.isTransaction, false)
})

test('permission errors do not disclose internal text and cannot start writes', t => {
  const { db } = fixture(t)
  const s = createCatalogService(db, { requirePermission() { throw Error('private path') } })
  const before = snapshot(db)
  error(s.saveCategory(category), 'FAILED')
  error(s.listUnits(), 'FAILED')
  assert.deepEqual(snapshot(db), before)
})

test('absolute session expiry denies reads and writes without waiting for a timer', async t => {
  const { db, login, service, auth } = fixture(t)
  const state = await login('admin')
  const clock = t.mock.method(Date, 'now', () => state.expiresAt + 1)
  try {
    denyAll(db, service)
    assert.equal(auth.getStateForAuthorization().status, 'signedOut')
  } finally {
    clock.mock.restore()
  }
})
