import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  rmSync, symlinkSync, writeFileSync
} from 'node:fs'
import { migrations } from '../scripts/aura-validation-migrations.mjs'
import { createBackupPaths } from '../src/main/backup/backupPaths.ts'
import { createBackupService } from '../src/main/backup/backupService.ts'
import { createBackupValidator, parseMetadata } from '../src/main/backup/backupValidation.ts'
import { createBackupHistory } from '../src/main/backup/backupHistory.ts'
import { createBackupRetention } from '../src/main/backup/backupRetention.ts'
import { createBackupRestoreService } from '../src/main/backup/backupRestore.ts'
import { recoverBeforeStartup } from '../src/main/backup/startupRecovery.ts'

function migrate(db) {
  for (const migration of migrations) {
    db.exec(migration.sql)
    db.exec('PRAGMA user_version=' + migration.version)
  }
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'aura-validation-recovery-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }))
  const paths = createBackupPaths(root)
  paths.ensureDirectories()
  const recovery = dirname(paths.restoreState)
  const validation = join(recovery, 'validation')
  const restart = () => recoverBeforeStartup(paths, migrate)
  const validator = createBackupValidator(paths, migrations)
  const retention = createBackupRetention(paths, createBackupHistory(paths, parseMetadata), validator)
  return { root, paths, recovery, validation, restart, validator, retention }
}

async function shop(t) {
  const f = fixture(t)
  const { paths, root } = f
  mkdirSync(join(root, 'database'))
  const file = join(root, 'database', 'aura-pos.db')
  const db = new DatabaseSync(file)
  try {
    migrate(db)
    db.exec(`
      INSERT INTO users(role_id,username,display_name,password_hash)
        SELECT id,'owner','Test Owner','fixture' FROM roles WHERE code='admin';
      INSERT INTO settings VALUES('setup.admin_created','1'),('test.value','before');
    `)
    const saved = await createBackupService(db, paths, '1.0.0').createBackup({ kind:'manual' })
    assert.equal(saved.ok, true)
    db.exec("UPDATE settings SET value='after' WHERE key='test.value'")
    const service = createBackupRestoreService({
      paths, migrations, createBackupService, createBackupValidator, appVersion:'1.0.0'
    })
    const id = saved.data.id
    const restore = () => service.restoreOffline({backupId:id, confirmed:true})
    return { ...f, file, id, restore }
  } finally { db.close() }
}

test('old empty and partial validation folders no longer block retention or a real restore', async t => {
  const { paths, recovery, file, restart, retention, restore, validator } = await shop(t)
  const empty = mkdtempSync(join(paths.staging, 'validate-'))
  const stale = mkdtempSync(join(paths.staging, 'validate-'))
  writeFileSync(join(stale, 'snapshot.db'), 'incomplete')
  writeFileSync(join(stale, 'snapshot.db-wal'), 'sidecar')
  const before = readFileSync(file)
  assert.equal(restart().action, 'clean')
  assert.equal(existsSync(empty), false)
  assert.deepEqual(readdirSync(paths.staging), [])
  const archives = readdirSync(recovery).filter(n => n.startsWith('abandoned-validation-'))
  const moved = archives.map(n => join(recovery, n, 'work')).find(dir => existsSync(join(dir, 'snapshot.db')))
  assert.ok(moved)
  assert.equal(readFileSync(join(moved,'snapshot.db'),'utf8'), 'incomplete')
  assert.equal(readFileSync(join(moved,'snapshot.db-wal'),'utf8'), 'sidecar')
  assert.equal(restart().action, 'clean')
  assert.deepEqual(readFileSync(file), before)
  assert.equal((await retention.preview()).ok, true)
  const result = await restore()
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal((await validator.validateBackup(result.data.safetyBackupId)).ok, true)
  const reopened = new DatabaseSync(file, { readOnly:true })
  try {
    assert.equal(reopened.prepare("SELECT value FROM settings WHERE key='test.value'").get().value, 'before')
  } finally { reopened.close() }
})

test('abrupt process exit after copying a real snapshot leaves staging free and is cleaned on restart', async t => {
  const { root, paths, id, validation, restart, retention, validator } = await shop(t)
  const script = `
    import fs from 'node:fs/promises'
    import { syncBuiltinESMExports } from 'node:module'
    import { createBackupPaths } from './src/main/backup/backupPaths.ts'
    import { migrations } from './scripts/aura-validation-migrations.mjs'
    const copy = fs.copyFile
    fs.copyFile = async (...args) => { await copy(...args); process.exit(73) }
    syncBuiltinESMExports()
    const { createBackupValidator } = await import('./src/main/backup/backupValidation.ts')
    await createBackupValidator(createBackupPaths(process.argv[1]), migrations).validateBackup(process.argv[2])
  `
  const child = spawnSync(process.execPath, ['--input-type=module','-e',script,root,id], {encoding:'utf8'})
  assert.equal(child.status, 73, child.stderr)
  assert.deepEqual(readdirSync(paths.staging), [])
  const dirs = readdirSync(validation)
  assert.equal(dirs.length, 1)
  assert.ok(existsSync(join(validation, dirs[0], 'snapshot.db')))
  assert.equal((await retention.preview()).ok, true)
  assert.equal(restart().action, 'clean')
  assert.deepEqual(readdirSync(validation), [])
  assert.equal((await validator.validateBackup(id)).ok, true)
  assert.deepEqual(readdirSync(validation), [])
})

test('live validation jobs and unknown workspace names survive startup', t => {
  const { validation, restart } = fixture(t)
  for (const name of ['validate-' + process.pid + '-aB12Cd','notes']) {
    mkdirSync(join(validation,name))
    writeFileSync(join(validation,name,'snapshot.db'),'keep')
  }
  assert.equal(restart().action,'clean')
  for (const name of readdirSync(validation)) {
    assert.equal(readFileSync(join(validation,name,'snapshot.db'),'utf8'),'keep')
  }
  assert.equal(readdirSync(validation).length,2)
})

test('legacy junctions, hard links and unexpected files are preserved and never followed', async t => {
  const { paths, root, restart, retention } = fixture(t)
  const outside = join(root,'outside')
  mkdirSync(outside)
  const original = join(outside,'snapshot.db')
  writeFileSync(original,'keep')
  const linked = join(paths.staging,'validate-123ABC')
  symlinkSync(outside,linked,process.platform === 'win32' ? 'junction' : 'dir')
  const hard = mkdtempSync(join(paths.staging,'validate-'))
  linkSync(original,join(hard,'snapshot.db'))
  const other = mkdtempSync(join(paths.staging,'validate-'))
  writeFileSync(join(other,'original.db'),'keep')
  for (const path of [linked,hard,other]) {
    assert.equal(restart().ok,false)
    assert.equal((await retention.preview()).code,'RECOVERY_REQUIRED')
    assert.equal(readFileSync(original,'utf8'),'keep')
    assert.ok(existsSync(path))
    rmSync(path,{recursive:true,force:true})
  }
  assert.equal(restart().action,'clean')
})

test('a genuine orphaned restore has priority over legacy validation housekeeping', t => {
  const { paths, restart } = fixture(t)
  const old = mkdtempSync(join(paths.staging,'validate-'))
  mkdirSync(join(paths.staging,'restore-orphan'))
  assert.equal(restart().reason,'ORPHANED_RESTORE')
  assert.ok(existsSync(old))
})

test('standalone validation handles older profiles and refuses redirected scratch storage', async t => {
  const { root, validation, validator, id } = await shop(t)
  rmSync(validation,{recursive:true,force:true})
  assert.equal((await validator.validateBackup(id)).ok,true)
  assert.deepEqual(readdirSync(validation),[])
  rmSync(validation,{recursive:true})
  const outside = join(root,'outside')
  mkdirSync(outside)
  symlinkSync(outside,validation,process.platform === 'win32' ? 'junction' : 'dir')
  assert.equal((await validator.validateBackup(id)).code,'STORAGE_UNAVAILABLE')
  assert.deepEqual(readdirSync(outside),[])
})
