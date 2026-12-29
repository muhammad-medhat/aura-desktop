import { CURRENT_SCHEMA_VERSION as currentSchema } from '../scripts/aura-validation-migrations.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, readdirSync, readFileSync, writeFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createBackupPaths } from '../src/main/backup/backupPaths.ts'
import { createBackupService } from '../src/main/backup/backupService.ts'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'aura-test-'))
  const source = join(root, 'shop.db')
  const db = new DatabaseSync(source)
  t.after(() => {
    db.close()
    rmSync(root, { recursive: true, force: true })
  })
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA user_version=${currentSchema}; CREATE TABLE sales(id INTEGER PRIMARY KEY, item TEXT); PRAGMA wal_checkpoint(TRUNCATE); INSERT INTO sales(item) VALUES ('سوار')`)
  const paths = createBackupPaths(root)
  paths.ensureDirectories()
  const service = createBackupService(db, paths, '1.0.0')
  return { paths, db, source, service }
}
const manual = { kind: 'manual' }

test('live WAL sale survives in a standalone copy with matching JSON and SHA-256', async t => {
  const { db, paths, source, service } = fixture(t)
  assert.ok(statSync(source + '-wal').size > 32)
  const result = await service.createBackup(manual)
  assert.equal(result.ok, true, JSON.stringify(result))
  const dir = paths.directories.manual
  const names = readdirSync(dir)
  assert.equal(names.length, 2)
  const file = join(dir, names.find(n => n.endsWith(result.data.id + '.db')))
  const data = JSON.parse(readFileSync(file.slice(0,-3) + '.json', 'utf8'))
  assert.deepEqual(data, result.data)
  assert.equal(data.schemaVersion, currentSchema)
  assert.equal(data.sizeBytes, statSync(file).size)
  assert.equal(data.sha256, createHash('sha256').update(readFileSync(file)).digest('hex'))
  db.exec("INSERT INTO sales(item) VALUES ('later')")
  assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal')
  const snapshot = new DatabaseSync(file, { readOnly: true })
  try {
    assert.equal(snapshot.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.equal(snapshot.prepare('SELECT item FROM sales').get().item, 'سوار')
    assert.equal(snapshot.prepare('SELECT count(*) AS n FROM sales').get().n, 1)
  } finally { snapshot.close() }
})

test('routes all four backup kinds', async t => {
  const { paths, service } = fixture(t)
  for (const kind of Object.keys(paths.directories)) {
    const result = await service.createBackup(kind === 'upgrade' ? { kind, schemaVersion: currentSchema } : { kind })
    assert.equal(result.data?.kind, kind)
    assert.equal(readdirSync(paths.directories[kind]).length, 2)
  }
})

test('rejects concurrent work even across services and releases lock', async t => {
  const { db, paths, service } = fixture(t)
  const first = service.createBackup(manual)
  const second = await createBackupService(db, paths, '1').createBackup(manual)
  assert.equal((await first).ok, true)
  assert.equal(second.code, 'BUSY')
  assert.equal((await service.createBackup(manual)).ok, true)
})

test('does not interfere with a pending transaction', async t => {
  const { db, service } = fixture(t)
  db.exec('BEGIN IMMEDIATE')
  assert.equal((await service.createBackup(manual)).code, 'BUSY')
  assert.equal(db.isTransaction, true)
  db.exec('ROLLBACK')
})

test('rejects invalid requests and cleans mismatched upgrades', async t => {
  const { paths, service } = fixture(t)
  for (const input of [null, { kind: '../' }, { kind: 'upgrade' }]) {
    assert.equal((await service.createBackup(input)).code, 'INVALID_INPUT')
  }
  assert.equal((await service.createBackup({ kind: 'upgrade', schemaVersion: currentSchema - 1 })).code, 'INCOMPATIBLE_SCHEMA')
  assert.deepEqual(readdirSync(paths.directories.upgrade), [])
  assert.equal((await service.createBackup(manual)).ok, true)
})

for (const key of ['partialDatabase', 'partialMetadata', 'database', 'metadata']) {
  test('preserves existing ' + key + ' and removes only owned files', async t => {
    const { paths, service } = fixture(t)
    const files = paths.newBackup(manual)
    paths.newBackup = () => files
    writeFileSync(files[key], 'keep')
    const result = await service.createBackup(manual)
    assert.equal(result.ok, false)
    assert.equal(readFileSync(files[key], 'utf8'), 'keep')
    assert.equal(readdirSync(paths.directories.manual).length, 1)
  })
}

test('storage errors return a public code without paths', async t => {
  const { paths, service } = fixture(t)
  paths.ensureDirectories = () => { throw Object.assign(new Error('private path'), { code: 'ENOSPC' }) }
  assert.deepEqual(await service.createBackup(manual), { ok: false, code: 'INSUFFICIENT_SPACE' })
})
