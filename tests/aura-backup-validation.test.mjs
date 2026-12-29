import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync, copyFileSync } from 'node:fs'
import { migrations, CURRENT_SCHEMA_VERSION as currentSchema } from '../scripts/aura-validation-migrations.mjs'
import { createBackupPaths } from '../src/main/backup/backupPaths.ts'
import { createBackupService } from '../src/main/backup/backupService.ts'
import { createBackupValidator } from '../src/main/backup/backupValidation.ts'

async function fixture(t, version = currentSchema, kind = 'manual') {
  const root = mkdtempSync(join(tmpdir(), 'aura-validation-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const paths = createBackupPaths(join(root, 'aura-pos'))
  const db = new DatabaseSync(join(root, 'test.db'))
  let result
  try {
    for (const m of migrations.slice(0, version)) db.exec(m.sql)
    db.exec('PRAGMA user_version=' + version)
    result = await createBackupService(db, paths, '1.0.0').createBackup({ kind, schemaVersion: version })
  } finally { db.close() }
  assert.equal(result.ok, true)
  const dir = paths.directories[kind]
  const file = join(dir, readdirSync(dir).find(n => n.endsWith('.db')))
  const json = file.slice(0,-3) + '.json'
  const meta = result.data
  const save = patch => writeFileSync(json, JSON.stringify({ ...meta, ...patch }))
  const resign = () => {
    const bytes = readFileSync(file)
    save({ sizeBytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') })
  }
  const edit = sql => {
    const snapshot = new DatabaseSync(file)
    try { snapshot.exec(sql) } finally { snapshot.close() }
    resign()
  }
  const { validateBackup } = createBackupValidator(paths, migrations)
  const validate = async (id = meta.id) => {
    const res = await validateBackup(id)
    assert.deepEqual(readdirSync(paths.staging), [])
    return res
  }
  return { root, paths, validate, meta, save, edit, resign, file, json }
}

test('valid current backup and CLI preserve both originals', async t => {
  const { root, validate, meta, file, json } = await fixture(t)
  const original = [file,json].map(f => readFileSync(f))
  assert.deepEqual(await validate(), { ok:true, data:{backup:meta,currentSchemaVersion:currentSchema,requiresMigration:false} })
  const output = execFileSync(process.execPath, ['scripts/aura-validate-backup.mjs',meta.id],
    { env:{ ...process.env, APPDATA:root }, encoding:'utf8' })
  assert.match(output, /foreignKeys/)
  assert.deepEqual([file,json].map(f => readFileSync(f)), original)
})

for (const [kind,version] of [['upgrade',11],['automatic',8],['safety',2]]) {
  test(kind + ' backup needs migration', async t => {
    const { validate } = await fixture(t, version, kind)
    assert.equal((await validate()).data.requiresMigration, true)
  })
}

test('invalid or unknown ID cannot open arbitrary paths', async t => {
  const {validate} = await fixture(t)
  assert.equal((await validate('../database/aura-pos.db')).code, 'INVALID_INPUT')
  assert.equal((await validate(randomUUID())).code, 'BACKUP_NOT_FOUND')
})

test('missing, malformed, oversized and inconsistent sidecars', async t => {
  const {validate,json,save} = await fixture(t)
  rmSync(json)
  assert.equal((await validate()).code, 'INVALID_METADATA')
  for (const text of ['{','null',' '.repeat(17000)]) {
    writeFileSync(json,text)
    assert.equal((await validate()).code, 'INVALID_METADATA')
  }
  for (const patch of [{application:'other'}, {id:randomUUID()}, {kind:'safety'}, {createdAt:'yesterday'},
    {sizeBytes:'50'}, {schemaVersion:0}, {sha256:'abc'}, {extra:1}]) {
    save(patch)
    assert.equal((await validate()).code, 'INVALID_METADATA')
  }
  save({formatVersion:2})
  assert.equal((await validate()).code, 'UNSUPPORTED_FORMAT')
})

test('size mismatch and single byte change fail before SQLite inspection', async t => {
  const {validate,save,file} = await fixture(t)
  save({sizeBytes:1})
  assert.equal((await validate()).code,'CHECKSUM_MISMATCH')
  save({})
  const bytes = readFileSync(file)
  bytes[100] ^= 1
  writeFileSync(file,bytes)
  assert.equal((await validate()).code,'CHECKSUM_MISMATCH')
})

test('malformed database fails even with a matching digest', async t => {
  const {validate,file,resign} = await fixture(t)
  writeFileSync(file,Buffer.alloc(4096,22))
  resign()
  assert.equal((await validate()).code,'INVALID_DATABASE')
})

test('future versions and mismatched user_version fail', async t => {
  const {validate,save,edit} = await fixture(t)
  save({schemaVersion:currentSchema + 1})
  assert.equal((await validate()).code,'INCOMPATIBLE_SCHEMA')
  edit('PRAGMA user_version=' + (currentSchema - 1))
  assert.equal((await validate()).code,'INCOMPATIBLE_SCHEMA')
})

test('missing view despite matching schema version fails', async t => {
  const {validate,edit} = await fixture(t)
  edit('DROP VIEW inventory_balances')
  assert.equal((await validate()).code,'INCOMPATIBLE_SCHEMA')
})

test('foreign key violation fails despite a valid checksum and schema', async t => {
  const {validate,edit} = await fixture(t)
  edit("PRAGMA foreign_keys=OFF; INSERT INTO users(role_id,username,display_name,password_hash) VALUES(9999,'user','User','test')")
  assert.equal((await validate()).code,'INVALID_DATABASE')
})

test('duplicate UUID rejected', async t => {
  const {validate,file,paths,meta} = await fixture(t)
  copyFileSync(file,join(paths.directories.safety,'other-'+meta.id+'.db'))
  assert.equal((await validate()).code,'INVALID_METADATA')
})
