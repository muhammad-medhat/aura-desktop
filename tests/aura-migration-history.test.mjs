import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { migrations, CURRENT_SCHEMA_VERSION } from '../scripts/aura-validation-migrations.mjs'
import { checkHistory, readHistory } from '../scripts/migration-history.mjs'
import { createBackupPaths } from '../src/main/backup/backupPaths.ts'
import { createBackupService } from '../src/main/backup/backupService.ts'
import { createBackupValidator } from '../src/main/backup/backupValidation.ts'
import { runProtectedUpgrade } from '../src/main/backup/preUpgrade.ts'

test('every registered migration matches the reviewed history, including Windows checkouts', () => {
  checkHistory(migrations)
  checkHistory(migrations.map(m => ({ ...m, sql: m.sql.replace(/\r?\n/g, '\r\n') })))
})

test('edits to inline SQL, seed values, names and triggers cannot silently change history', () => {
  for (const [version, field, before, after] of [
    [1, 'sql', 'STRICT', ''],
    [11, 'sql', 'EGP', 'USD'],
    [12, 'name', /^/, 'New '],
    [13, 'sql', 'COLLATE BINARY', 'COLLATE NOCASE']
  ]) {
    const edited = migrations.map(m => m.version === version
      ? { ...m, [field]: m[field].replace(before, after) } : m)
    assert.throws(() => checkHistory(edited), new RegExp('Migration ' + version + ' changed'))
  }
})

test('deletion, reordering and unreviewed additions fail the build check', () => {
  assert.throws(() => checkHistory(migrations.slice(0, -1)), /disappeared/)
  assert.throws(() => checkHistory([...migrations].reverse()), /Migration 1 changed/)
  assert.throws(() => checkHistory(migrations, readHistory().slice(0, -1)), /append these hashes/)
})

for (const { version } of migrations) {
  test('protected startup and backup validation from schema ' + version, async t => {
    // Pin the SQL before using a prefix to recreate a historical shop.
    checkHistory(migrations)
    const root = mkdtempSync(join(tmpdir(), 'aura-history-'))
    const db = new DatabaseSync(join(root, 'shop.db'))
    t.after(() => {
      if (db.isOpen) db.close()
      rmSync(root, { recursive: true, force: true, maxRetries: 5 })
    })
    const paths = createBackupPaths(root)
    paths.ensureDirectories()
    db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF')
    for (const m of migrations.slice(0, version)) {
      db.exec(m.sql)
      db.exec('PRAGMA user_version=' + m.version)
    }
    db.exec("INSERT OR REPLACE INTO settings(key,value) VALUES ('store.name_ar','متجر قديم')")
    const options = { paths, migrations, createBackupService, createBackupValidator, appVersion: '1.0.0' }
    const report = await runProtectedUpgrade(db, options)
    const older = version < CURRENT_SCHEMA_VERSION
    assert.equal(report.from, version)
    assert.equal(report.to, CURRENT_SCHEMA_VERSION)
    assert.equal(report.status, older ? 'upgraded' : 'current')
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, CURRENT_SCHEMA_VERSION)
    assert.equal(db.prepare("SELECT value FROM settings WHERE key='store.name_ar'").get().value, 'متجر قديم')
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    let id = report.backupId
    if (!older) {
      assert.equal(id, null)
      const result = await createBackupService(db, paths, '1.0.0').createBackup({ kind: 'manual' })
      assert.equal(result.ok, true, result.code)
      id = result.data.id
    }
    const checked = await createBackupValidator(paths, migrations).validateBackup(id)
    assert.equal(checked.ok, true, checked.code)
    assert.equal(checked.data.backup.schemaVersion, version)
    assert.equal(checked.data.backup.kind, older ? 'upgrade' : 'manual')
    assert.equal(checked.data.requiresMigration, older)
    assert.equal((await runProtectedUpgrade(db, options)).status, 'current')
  })
}

test('version 14 flags only previously unused staff accounts, preserving credentials', t=>{
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  for(const m of migrations.slice(0,13)) db.exec(m.sql)
  db.exec(`INSERT INTO users(role_id,username,display_name,password_hash)
    SELECT id,code,code,'preserved' FROM roles;
    INSERT INTO users(role_id,username,display_name,password_hash,last_login_at)
    SELECT id,'existing','Existing','preserved',CURRENT_TIMESTAMP FROM roles WHERE code='manager';
    UPDATE users SET is_active=0 WHERE username='cashier'`)
  db.exec(migrations[13].sql)
  const rows=db.prepare('SELECT * FROM users').all()
  assert.deepEqual(Object.fromEntries(rows.map(r=>[r.username,r.must_change_password])),
    {admin:0,manager:1,cashier:1,existing:0})
  assert.ok(rows.every(r=>r.password_hash==='preserved'))
  assert.equal(rows.find(r=>r.username==='cashier').is_active,0)
})
