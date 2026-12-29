import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { runMigrations } from '../src/main/database/migrate.ts'
import { createUnitRepository } from '../src/main/database/unitRepository.ts'
import { parseUnitQuantity as parse, formatUnitQuantity as format } from '../src/shared/unitQuantity.ts'

function fixture(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => { if (db.isOpen) db.close() })
  db.exec('PRAGMA foreign_keys = ON')
  runMigrations(db)
  const repo = createUnitRepository(db)
  const create = (code, decimalPlaces = 0, nameAr = 'صندوق', nameEn = 'Box') =>
    repo.saveUnit({ mode: 'create', values: { code, decimalPlaces, nameAr, nameEn } })
  const edit = (expected, values) => repo.saveUnit({ mode: 'edit', expected, values })
  const active = (id, value) => repo.setUnitActive({ id, active: value })
  return { db, ...repo, create, edit, active }
}

function ok(reply) {
  assert.equal(reply.ok, true, JSON.stringify(reply))
  return reply.data
}

function error(reply, code) {
  assert.deepEqual(reply, { ok: false, code })
}

test('five seeded units retain their codes, identity, precision and activation', t => {
  const r = fixture(t)
  assert.equal(ok(r.listUnits()).items.length, 5)
  for (const code of ['pcs', 'kg', 'g', 'm', 'L']) {
    const unit = ok(r.getUnitByCode(code.toUpperCase()))
    assert.equal(unit.code, code)
    assert.equal(unit.decimalPlaces, code === 'pcs' ? 0 : 3)
    assert.equal(unit.active, true)
    assert.deepEqual(ok(r.getUnit(unit.id)), unit)
  }
})

test('Arabic and English codes, trimmed labels and all supported precisions', t => {
  const r = fixture(t)
  for (const [places, code] of ['BX', 'عبوة', 'pack_3', 'm-2'].entries()) {
    const row = ok(r.create(' ' + code + ' ', places, ' صندوق ', ' Box '))
    assert.deepEqual(row, { id: row.id, code, decimalPlaces: places, active: true,
      nameAr: 'صندوق', nameEn: 'Box' })
  }
})

test('codes remain unique when deactivated and compare without ASCII case', t => {
  const r = fixture(t)
  error(r.create(' KG '), 'DUPLICATE_UNIT_CODE')
  const row = ok(r.create('Box'))
  ok(r.active(row.id, false))
  error(r.create('box'), 'DUPLICATE_UNIT_CODE')
  assert.equal(ok(r.getUnitByCode('BOX')).active, false)
  assert.deepEqual(ok(r.active(row.id, true)), row)
})

test('malformed codes, missing labels, injected fields and invalid precision do not persist', t => {
  const r = fixture(t)
  for (const code of [null, 2, '', '  ', 'a b', 'a/b', 'x\u0000', 'z'.repeat(25), '_', "a'b", 'x\uD800']) {
    error(r.create(code), 'INVALID_INPUT')
  }
  for (const p of [-1, 4, 0.5, NaN, '2', null]) error(r.create('box', p), 'INVALID_PRECISION')
  error(r.create('bx', 0, ''), 'INVALID_INPUT')
  error(r.create('bx', 0, 'علبة', ' '), 'INVALID_INPUT')
  error(r.saveUnit({ mode: 'create', values: { ...ok(r.getUnitByCode('g')) } }), 'INVALID_INPUT')
  assert.equal(ok(r.listUnits()).items.length, 5)
})

test('name-only edit preserves precision and code, including SQLite precision trigger', t => {
  const r = fixture(t)
  const kg = ok(r.getUnitByCode('kg'))
  const labels = { nameAr: 'كيلوغرام', nameEn: 'Kilo' }
  error(r.edit(kg, { ...labels, decimalPlaces: 0 }), 'INVALID_PRECISION')
  error(r.edit(kg, { ...labels, code: 'new' }), 'INVALID_INPUT')
  assert.throws(() => r.db.prepare('UPDATE units SET decimal_places=0 WHERE id=?').run(kg.id),
    /precision is fixed/)
  assert.deepEqual(ok(r.edit(kg, labels)), { ...kg, ...labels })
})

test('stale edits cannot overwrite newer labels or activation changes', t => {
  const r = fixture(t)
  const a = ok(r.create('box'))
  const labels = { nameAr: 'علبة', nameEn: 'Package' }
  const b = ok(r.edit(a, labels))
  error(r.edit(a, labels), 'STALE_RECORD')
  ok(r.active(b.id, false))
  error(r.edit(b, labels), 'STALE_RECORD')
  assert.equal(ok(r.getUnit(b.id)).active, false)
})

test('default follows current settings, independent of code casing', t => {
  const r = fixture(t)
  const piece = ok(r.getUnitByCode('pcs'))
  error(r.active(piece.id, false), 'IN_USE')
  r.db.exec("UPDATE settings SET value='KG' WHERE key='inventory.default_unit_code'")
  error(r.active(ok(r.getUnitByCode('kg')).id, false), 'IN_USE')
  assert.equal(ok(r.active(piece.id, false)).active, false)
})

test('active variants block deactivation, archived links survive reactivation', t => {
  const r = fixture(t)
  const unit = ok(r.create('bag', 2))
  r.db.exec("INSERT INTO products(name_en) VALUES ('Beads')")
  r.db.prepare(`INSERT INTO product_variants(product_id, unit_id, sku, cost_minor, price_minor)
    VALUES (1, ?, 'BAG-A', 200, 300)`).run(unit.id)
  error(r.active(unit.id, false), 'IN_USE')
  r.db.exec('UPDATE product_variants SET is_active = 0')
  for (const active of [false, false, true, true]) {
    assert.equal(ok(r.active(unit.id, active)).active, active)
  }
  assert.equal(r.db.prepare('SELECT unit_id FROM product_variants').get().unit_id, unit.id)
  assert.equal(ok(r.getUnit(unit.id)).decimalPlaces, 2)
})

test('search by code or bilingual labels, literal wildcards, active status and pagination', t => {
  const r = fixture(t)
  const a = ok(r.create('box_2'))
  ok(r.create('boxA2', 0, 'حقيبة', 'Bag'))
  for (const search of ['BOX_', 'ندوق', '_2']) {
    assert.deepEqual(ok(r.listUnits({ search })).items, [a])
  }
  assert.deepEqual(ok(r.listUnits({ search: '%' })).items, [])
  assert.equal(ok(r.listUnits({ search: 'iteR' })).items[0].code, 'L')
  const page = ok(r.listUnits({ limit: 2 }))
  const rest = ok(r.listUnits({ limit: 5, offset: 2 }))
  assert.equal(page.more, true)
  assert.equal(rest.more, false)
  assert.deepEqual([...page.items, ...rest.items], ok(r.listUnits()).items)
  ok(r.active(a.id, false))
  assert.deepEqual(ok(r.listUnits({ active: false, search: 'BOX' })).items.map(u => u.id), [a.id])
})

test('invalid requests and missing records have distinct public errors', t => {
  const r = fixture(t)
  for (const f of [null, [], { active: 1 }, { limit: 101 }, { offset: -1 }, { search: 3 }, { sql: '' }]) {
    error(r.listUnits(f), 'INVALID_INPUT')
  }
  for (const id of [0, '1', -1, 1.1, null]) error(r.getUnit(id), 'INVALID_INPUT')
  error(r.active(1, 0), 'INVALID_INPUT')
  error(r.getUnit(1000), 'NOT_FOUND')
  error(r.getUnitByCode('missing'), 'NOT_FOUND')
  error(r.active(1000, false), 'NOT_FOUND')
})

test('failed writes roll back, respect caller transactions and hide database details', t => {
  const r = fixture(t)
  r.db.exec('BEGIN')
  error(r.create('tmp'), 'BUSY')
  assert.equal(r.db.isTransaction, true)
  r.db.exec(`ROLLBACK; CREATE TRIGGER stop_unit AFTER INSERT ON units
    BEGIN SELECT RAISE(FAIL, 'internal details'); END`)
  error(r.create('tmp'), 'FAILED')
  assert.equal(r.db.isTransaction, false)
  error(r.getUnitByCode('tmp'), 'NOT_FOUND')
  r.db.exec('DROP TRIGGER stop_unit')
  ok(r.create('tmp'))
})

test('English and Arabic quantities scale exactly without decimal rounding', () => {
  assert.equal(parse('١٫٢٥٠', 3), 1250)
  assert.equal(parse('۰.۰۱', 2), 1)
  assert.equal(parse(' 1.2 ', 3), 1200)
  assert.equal(parse('0.29', 2), 29)
  assert.equal(parse('٠', 0), 0)
  assert.equal(format(1250, 3), '1.250')
  assert.equal(format(-5, 3), '-0.005')
  for (const p of [0, 1, 2, 3]) {
    for (const n of [0, 1, 29, 100, 1001, Number.MAX_SAFE_INTEGER]) {
      assert.equal(parse(format(n, p), p), n)
    }
  }
})

test('fractional pieces, excess precision, unsafe totals and ambiguous input are rejected', () => {
  assert.equal(parse('1.5', 0), null)
  assert.equal(parse('1.230', 2), null)
  assert.equal(parse('1', 4), null)
  for (const input of ['1.0001', '1e3', '1,234', '١٬٠٠٠', '-1', '', '.', '1.', '9007199254740.992', 1]) {
    assert.equal(parse(input, 3), null)
  }
  assert.throws(() => format(1.2, 3), RangeError)
  assert.throws(() => format(1, 4), RangeError)
})

test('a rename preserves historical quantities and the live balance in the inventory view', t => {
  const r = fixture(t)
  const unit = ok(r.getUnitByCode('kg'))
  r.db.exec(`
    INSERT INTO users(role_id, username, display_name, password_hash)
      SELECT id, 'fixture', 'Test', 'fixture-only' FROM roles WHERE code='admin';
    INSERT INTO products(name_en) VALUES ('Copper');
  `)
  r.db.prepare(`INSERT INTO product_variants(product_id, unit_id, sku, cost_minor, price_minor)
    VALUES (1, ?, 'CU', 100, 200)`).run(unit.id)
  const insert = r.db.prepare(`INSERT INTO stock_movements
    (variant_id, user_id, movement_type, quantity_change_scaled, notes)
    VALUES (1, 1, ?, ?, 'Test')`)
  insert.run('opening', parse('١٫٢٥٠', unit.decimalPlaces))
  insert.run('damage', -parse('0.005', unit.decimalPlaces))
  const changed = ok(r.edit(unit, { nameAr: 'كيلوغرام', nameEn: 'Kilogram' }))
  const row = r.db.prepare('SELECT * FROM inventory_balances WHERE variant_id = 1').get()
  assert.equal(row.unit_code, changed.code)
  assert.equal(format(row.quantity_scaled, row.decimal_places), '1.245')
  assert.equal(r.db.prepare('SELECT count(*) AS n FROM stock_movements').get().n, 2)
})
