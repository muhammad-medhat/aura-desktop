import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  rmSync,
  readdirSync,
  existsSync,
  mkdirSync,
  linkSync
} from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { migrations, CURRENT_SCHEMA_VERSION as currentSchema } from '../scripts/aura-validation-migrations.mjs'
import { createBackupPaths } from '../src/main/backup/backupPaths.ts'
import { createBackupService } from '../src/main/backup/backupService.ts'
import { createBackupHistory } from '../src/main/backup/backupHistory.ts'
import { parseMetadata, createBackupValidator } from '../src/main/backup/backupValidation.ts'
import { createBackupRetention, defaultRetention } from '../src/main/backup/backupRetention.ts'
import { stripVTControlCharacters } from 'node:util'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'aura-retention-'))
  const db = new DatabaseSync(join(root, 'test.db'))
  t.after(() => {
    db.close()
    rmSync(root, { recursive: true, force: true })
  })
  for (const m of migrations) db.exec(m.sql)
  db.exec('PRAGMA user_version=' + currentSchema)
  const paths = createBackupPaths(join(root, 'aura-pos'))
  paths.ensureDirectories()
  const lock = join(dirname(paths.restoreState), 'retention.lock')
  const writer = createBackupService(db, paths, '1.0.0')
  const history = createBackupHistory(paths, parseMetadata)
  const validator = createBackupValidator(paths, migrations)
  const make = (policy, v = validator) => createBackupRetention(paths, history, v, policy)
  const service = make({ automatic: 1, safety: 1, upgrade: 1 })
  let day = 0
  async function add(kind = 'automatic') {
    const result = await writer.createBackup({ kind, schemaVersion: currentSchema })
    assert.equal(result.ok, true)
    const m = result.data
    const dir = paths.directories[kind]
    const original = join(
      dir,
      readdirSync(dir).find((name) => name.endsWith(m.id + '.db'))
    )
    // Move fixture timestamps onto consecutive days for deterministic order.
    const time = new Date(Date.UTC(2026, 0, ++day))
    const stamp = time.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-') + 'Z'
    const file = original.replace(/\d{8}-\d{6}Z/, stamp)
    const json = file.slice(0, -3) + '.json'
    const bytes = readFileSync(original)
    rmSync(original)
    rmSync(original.slice(0, -3) + '.json')
    writeFileSync(file, bytes)
    writeFileSync(json, JSON.stringify({ ...m, createdAt: time.toISOString() }))
    return { file, json, id: m.id, size: m.sizeBytes }
  }
  async function preview(s = service) {
    const result = await s.preview()
    assert.equal(result.ok, true, JSON.stringify(result))
    return result.data
  }
  return { root, paths, lock, add, make, service, preview, validator }
}

test('defaults, empty catalog and minimum limits', async (t) => {
  const { make, preview } = fixture(t)
  assert.deepEqual(defaultRetention, { automatic: 30, safety: 10, upgrade: 5 })
  assert.deepEqual((await preview(make())).entries, [])
  for (const p of [
    { manual: 0 },
    { automatic: 0 },
    { safety: -1 },
    { upgrade: 1.2 },
    { automatic: '2' },
    null
  ]) {
    assert.throws(() => make(p), /INVALID_INPUT/)
  }
})

test('manual copies remain untouched in preview, CLI and apply', async (t) => {
  const { root, add, preview, service } = fixture(t)
  const m = await add('manual')
  const before = readFileSync(m.file)
  const plan = await preview()
  assert.equal(plan.entries[0].reason, 'MANUAL')
  const text = execFileSync(process.execPath, ['scripts/aura-retention-preview.mjs'], {
    env: { ...process.env, APPDATA: root },
    encoding: 'utf8'
  })
  // assert.match(text,/remove 0/)
  assert.match(stripVTControlCharacters(text), /^remove 0\r?$/m)
  assert.deepEqual((await service.apply(plan.token)).data.removedIds, [])
  assert.deepEqual(readFileSync(m.file), before)
})

test('preview is non-destructive and apply removes only excess verified pairs in each category', async (t) => {
  const { add, preview, service, paths } = fixture(t)
  const older = [],
    newer = []
  for (const kind of ['automatic', 'safety', 'upgrade']) {
    older.push(await add(kind))
    newer.push(await add(kind))
  }
  const plan = await preview()
  assert.equal(
    plan.removableDatabaseBytes,
    older.reduce((s, r) => s + r.size, 0)
  )
  for (const r of older) assert.ok(existsSync(r.file) && existsSync(r.json))
  const applied = await service.apply(plan.token)
  assert.equal(applied.data.stopped, null)
  assert.deepEqual(applied.data.removedIds.sort(), older.map((r) => r.id).sort())
  for (const r of older) assert.ok(!existsSync(r.file) && !existsSync(r.json))
  for (const r of newer) assert.ok(existsSync(r.file) && existsSync(r.json))
  assert.equal((await preview()).removableDatabaseBytes, 0)
  assert.deepEqual(readdirSync(paths.staging), [])
})

test('corrupt newest backup cannot displace the last good backup', async (t) => {
  const { add, preview, service } = fixture(t)
  const old = await add()
  const bad = await add()
  writeFileSync(bad.file, Buffer.alloc(bad.size))
  const plan = await preview()
  assert.deepEqual(
    plan.entries.map((r) => r.reason),
    ['VALIDATION_FAILED', 'VERIFIED_KEEP']
  )
  assert.deepEqual((await service.apply(plan.token)).data.removedIds, [])
  assert.ok(existsSync(old.file) && existsSync(bad.file))
})

test('incomplete, invalid and partial entries stay available for review', async (t) => {
  const { add, preview, service } = fixture(t)
  const a = await add(),
    b = await add(),
    c = await add()
  rmSync(a.json)
  writeFileSync(b.json, 'bad')
  writeFileSync(c.file + '.partial', 'pending')
  const plan = await preview()
  assert.ok(plan.entries.every((r) => r.action === 'review'))
  assert.deepEqual((await service.apply(plan.token)).data.removedIds, [])
  assert.ok([a, b, c].every((r) => existsSync(r.file)))
})

test('stale token rejected after change in history', async (t) => {
  const { add, preview, service } = fixture(t)
  const old = await add()
  await add()
  const plan = await preview()
  await add()
  assert.equal((await service.apply(plan.token)).code, 'BUSY')
  assert.ok(existsSync(old.file))
})

test('apply revalidates retained backups even after successful preview', async (t) => {
  const { add, preview, service } = fixture(t)
  const old = await add(),
    keep = await add()
  const plan = await preview()
  writeFileSync(keep.file, Buffer.alloc(keep.size))
  assert.equal((await service.apply(plan.token)).code, 'BUSY')
  assert.ok(existsSync(old.file))
})

test('any restore marker or staging content blocks cleanup', async (t) => {
  const { paths, add, preview, service } = fixture(t)
  const old = await add()
  await add()
  const plan = await preview()
  writeFileSync(paths.restoreState, '{}')
  assert.equal((await service.apply(plan.token)).code, 'RECOVERY_REQUIRED')
  rmSync(paths.restoreState)
  writeFileSync(join(paths.staging, 'pending'), 'x')
  assert.equal((await service.preview()).code, 'RECOVERY_REQUIRED')
  assert.ok(existsSync(old.file))
})

test('active lock and invalid tokens cannot start cleanup', async (t) => {
  const { service, lock } = fixture(t)
  assert.equal((await service.apply('bad')).code, 'INVALID_INPUT')
  mkdirSync(lock)
  assert.equal((await service.preview()).code, 'BUSY')
  assert.equal((await service.apply('0'.repeat(64))).code, 'BUSY')
  assert.ok(existsSync(lock))
})

test('validation storage failure blocks removal and releases lock', async (t) => {
  const { add, make, lock, preview } = fixture(t)
  const old = await add()
  await add()
  const plan = await preview()
  const broken = make(
    { automatic: 1 },
    { validateBackup: async () => ({ ok: false, code: 'STORAGE_UNAVAILABLE' }) }
  )
  assert.equal((await broken.apply(plan.token)).code, 'STORAGE_UNAVAILABLE')
  assert.ok(existsSync(old.file) && !existsSync(lock))
})

test('hard linked candidate is preserved', async (t) => {
  const { add, service, root } = fixture(t)
  const old = await add()
  await add()
  linkSync(old.file, join(root, 'alias'))
  assert.equal((await service.preview()).code, 'BUSY')
  assert.ok(existsSync(old.file))
})

test('simultaneous operations on a service are blocked', async (t) => {
  const { service } = fixture(t)
  const a = service.preview()
  assert.equal((await service.preview()).code, 'BUSY')
  assert.equal((await a).ok, true)
})

test('locked database during pair removal restores the metadata without overwriting files', async (t) => {
  const { default: fs } = await import('node:fs')
  const { syncBuiltinESMExports } = await import('node:module')
  const { add, preview, service, lock } = fixture(t)
  const old = await add()
  await add()
  const plan = await preview()
  const original = readFileSync(old.json)
  const rename = fs.renameSync
  let blocked = false
  try {
    fs.renameSync = (src, dst) => {
      if (src === old.file) {
        blocked = true
        throw Object.assign(new Error('simulated file lock'), { code: 'EPERM' })
      }
      return rename(src, dst)
    }
    syncBuiltinESMExports()
    assert.equal((await service.apply(plan.token)).code, 'STORAGE_UNAVAILABLE')
  } finally {
    fs.renameSync = rename
    syncBuiltinESMExports()
  }
  assert.ok(blocked)
  assert.deepEqual(readFileSync(old.json), original)
  assert.ok(existsSync(old.file) && !existsSync(lock))
})

test('restore starting during validation prevents the first removal', async (t) => {
  const { paths, validator, add, make, preview, lock } = fixture(t)
  const old = await add()
  await add()
  const plan = await preview()
  const service = make(
    { automatic: 1, safety: 1, upgrade: 1 },
    {
      async validateBackup(id) {
        const result = await validator.validateBackup(id)
        if (id === old.id) writeFileSync(paths.restoreState, '{}')
        return result
      }
    }
  )
  assert.equal((await service.apply(plan.token)).code, 'RECOVERY_REQUIRED')
  assert.ok(existsSync(old.file) && !existsSync(lock))
})
