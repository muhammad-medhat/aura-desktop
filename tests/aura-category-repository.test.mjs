import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runMigrations } from '../src/main/database/migrate.ts'
import { createCategoryRepository } from '../src/main/database/categoryRepository.ts'

function fixture(t, file = ':memory:') {
  const db = new DatabaseSync(file)
  t.after(() => { if (db.isOpen) db.close() })
  db.exec('PRAGMA foreign_keys = ON')
  runMigrations(db)
  const repo = createCategoryRepository(db)
  const add = (nameAr, nameEn = null) => repo.saveCategory({ mode: 'create', values: { nameAr, nameEn } })
  const edit = (expected, nameAr, nameEn = null) =>
    repo.saveCategory({ mode: 'edit', expected, values: { nameAr, nameEn } })
  return { db, ...repo, add, edit }
}

function ok(reply) {
  assert.equal(reply.ok, true, JSON.stringify(reply))
  return reply.data
}

function error(reply, code) {
  assert.deepEqual(reply, { ok: false, code })
}

test('empty catalog, Arabic, English and bilingual names round trip', t => {
  const r = fixture(t)
  assert.deepEqual(ok(r.listCategories()), { items: [], more: false })
  const first = ok(r.add('  ساعات  ', ' '))
  assert.deepEqual(first, { id: 1, active: true, nameAr: 'ساعات', nameEn: null })
  assert.deepEqual(ok(r.getCategory(first.id)), first)
  assert.equal(ok(r.add(null, ' Bags ')).nameEn, 'Bags')
  assert.equal(ok(r.add('خواتم', 'Rings')).nameAr, 'خواتم')
})

test('duplicate names are checked per language including inactive rows', t => {
  const r = fixture(t)
  const a = ok(r.add('ساعات', 'Watches'))
  const b = ok(r.add(null, 'Cases'))
  ok(r.setCategoryActive({ id: a.id, active: false }))
  error(r.add(' ساعات ', 'New'), 'DUPLICATE_NAME')
  error(r.add(null, 'WATCHES'), 'DUPLICATE_NAME')
  error(r.edit(b, null, 'watches'), 'DUPLICATE_NAME')
  assert.deepEqual(ok(r.getCategory(b.id)), b)
  assert.equal(ok(r.listCategories()).items.length, 2)
})

test('updates preserve IDs, allow case-only changes and detect stale names and status', t => {
  const r = fixture(t)
  const old = ok(r.add(null, 'cases'))
  const next = ok(r.edit(old, null, 'Cases'))
  assert.equal(next.id, old.id)
  error(r.edit(old, 'حافظات'), 'STALE_RECORD')
  const inactive = ok(r.setCategoryActive({ id: next.id, active: false }))
  error(r.edit(next, 'حافظات'), 'STALE_RECORD')
  assert.equal(ok(r.edit(inactive, 'حافظات', 'Cases')).active, false)
})

test('literal search supports Arabic, English, SQL wildcard characters and quotes', t => {
  const r = fixture(t)
  const a = ok(r.add('حقائب', "Women's 50%_Off"))
  ok(r.add('ساعات', 'Watches'))
  for (const search of ['قائ', ' WOMEN ', '%', '_', "'s"]) {
    assert.deepEqual(ok(r.listCategories({ search })).items, [a])
  }
  assert.equal(ok(r.listCategories({ search: "' OR 1=1 --" })).items.length, 0)
})

test('stable pagination and active filters combine with search', t => {
  const r = fixture(t)
  for (const name of ['Cables', 'Cases', 'Cards']) ok(r.add(null, name))
  ok(r.setCategoryActive({ id: 3, active: false }))
  const first = ok(r.listCategories({ limit: 2 }))
  assert.deepEqual(first.items.map(c => c.id), [1, 3])
  assert.equal(first.more, true)
  const last = ok(r.listCategories({ limit: 2, offset: 2 }))
  assert.deepEqual(last.items.map(c => c.id), [2])
  assert.equal(last.more, false)
  assert.deepEqual(ok(r.listCategories({ search: 'ca', active: true })).items.map(c => c.id), [1, 2])
  assert.deepEqual(ok(r.listCategories({ active: false })).items.map(c => c.id), [3])
})

test('active products block deactivation, inactive products keep their link through reactivation', t => {
  const r = fixture(t)
  const { id } = ok(r.add('ساعات'))
  r.db.prepare('INSERT INTO products(category_id, name_en) VALUES (?, ?)').run(id, 'Watch')
  error(r.setCategoryActive({ id, active: false }), 'IN_USE')
  assert.equal(ok(r.getCategory(id)).active, true)
  r.db.exec('UPDATE products SET is_active = 0')
  for (const active of [false, false, true, true]) {
    assert.equal(ok(r.setCategoryActive({ id, active })).active, active)
  }
  assert.equal(r.db.prepare('SELECT category_id FROM products').get().category_id, id)
})

test('rejects invalid names, malformed text, unsupported fields and modes without writes', t => {
  const r = fixture(t)
  for (const value of [null, '', '  ', 1, '\u0000x', '\uD800', 'x'.repeat(151)]) {
    error(r.add(value), 'INVALID_INPUT')
  }
  for (const input of [null, [], {}, { mode: 'edit' }, { mode: 'remove', values: {} },
    { mode: 'create', values: { nameAr: 'أ', nameEn: null, active: false } },
    { mode: 'create', values: { nameAr: 'أ', nameEn: null }, expected: null }]) {
    error(r.saveCategory(input), 'INVALID_INPUT')
  }
  assert.equal(ok(r.listCategories()).items.length, 0)
})

test('bad IDs, status and filters fail closed, valid missing IDs return NOT_FOUND', t => {
  const r = fixture(t)
  for (const id of [0, -1, '1', null, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    error(r.getCategory(id), 'INVALID_INPUT')
    error(r.setCategoryActive({ id, active: true }), 'INVALID_INPUT')
  }
  for (const filter of [null, [], { active: 1 }, { limit: 101 }, { limit: 0 },
    { offset: -1 }, { search: null }, { sort: 'id' }]) error(r.listCategories(filter), 'INVALID_INPUT')
  error(r.setCategoryActive({ id: 1, active: 0 }), 'INVALID_INPUT')
  error(r.getCategory(8), 'NOT_FOUND')
  error(r.setCategoryActive({ id: 8, active: true }), 'NOT_FOUND')
  error(r.edit({ id: 8, nameAr: 'أ', nameEn: null, active: true }, 'ب'), 'NOT_FOUND')
})

test('caller-owned transactions stay open and untouched', t => {
  const r = fixture(t)
  r.db.exec("BEGIN; INSERT INTO categories(name_en) VALUES ('Pending')")
  error(r.add('أ'), 'BUSY')
  assert.equal(r.db.isTransaction, true)
  assert.equal(ok(r.listCategories()).items.length, 1)
  r.db.exec('ROLLBACK')
  assert.equal(ok(r.listCategories()).items.length, 0)
})

test('database failure rolls back changes, hides internal errors and releases the lock', t => {
  const r = fixture(t)
  r.db.exec(`CREATE TRIGGER fail_insert AFTER INSERT ON categories
    BEGIN SELECT RAISE(FAIL, 'private database detail'); END`)
  error(r.add('أ'), 'FAILED')
  assert.equal(r.db.isTransaction, false)
  assert.equal(ok(r.listCategories()).items.length, 0)
  r.db.exec('DROP TRIGGER fail_insert')
  ok(r.add('أ'))
  r.db.close()
  error(r.listCategories(), 'FAILED')
})

test('two connections report busy and reject a stale snapshot after another writer commits', t => {
  const root = mkdtempSync(join(tmpdir(), 'aura-category-'))
  const file = join(root, 'shop.db')
  const a = fixture(t, file)
  const db = new DatabaseSync(file)
  t.after(() => {
    if (db.isOpen) db.close()
    if (a.db.isOpen) a.db.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })
  const b = createCategoryRepository(db)
  const initial = ok(a.add('أ'))
  db.exec('BEGIN IMMEDIATE')
  error(a.edit(initial, 'ب'), 'BUSY')
  db.exec('ROLLBACK')
  const next = ok(b.saveCategory({ mode: 'edit', expected: initial, values: { nameAr: 'ج', nameEn: null } }))
  error(a.edit(initial, 'ب'), 'STALE_RECORD')
  assert.deepEqual(ok(a.getCategory(initial.id)), next)
})
