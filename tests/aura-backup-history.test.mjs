import { CURRENT_SCHEMA_VERSION as currentSchema } from '../scripts/aura-validation-migrations.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { basename, join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync, readdirSync, renameSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { createBackupPaths } from '../src/main/backup/backupPaths.ts'
import { createBackupService } from '../src/main/backup/backupService.ts'
import { parseMetadata } from '../src/main/backup/backupValidation.ts'
import { createBackupHistory } from '../src/main/backup/backupHistory.ts'

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'aura-history-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const paths = createBackupPaths(join(root, 'aura-pos'))
  paths.ensureDirectories()
  const history = createBackupHistory(paths, parseMetadata)
  function pair(kind = 'manual', day = 1) {
    const date = new Date(Date.UTC(2026, 11, day, 10, 30, 0, 123))
    const files = paths.newBackup({ kind, schemaVersion: currentSchema }, date)
    const id = basename(files.database).slice(-39,-3)
    const meta = { id, kind, formatVersion:1, application:'aura-pos', createdAt:date.toISOString(),
      appVersion:'1.0.0', schemaVersion:currentSchema, sizeBytes:4, sha256:'a'.repeat(64) }
    writeFileSync(files.database,'demo')
    writeFileSync(files.metadata, JSON.stringify(meta))
    return { ...files, meta }
  }
  async function rows(filter) {
    const result = await history.getHistory(filter)
    assert.equal(result.ok,true,JSON.stringify(result))
    return result.data
  }
  return { paths, root, history, pair, rows }
}

test('empty history ignores unrelated files and never creates a database', async t => {
  const { paths, rows } = fixture(t)
  writeFileSync(join(paths.directories.manual,'notes.json'),'{}')
  assert.deepEqual(await rows(),[])
  assert.deepEqual(readdirSync(paths.directories.manual),['notes.json'])
})

test('real SQLite snapshot is discoverable through the service and CLI without opening the source', async t => {
  const { paths, root, history } = fixture(t)
  const source = join(root,'test.db')
  const db = new DatabaseSync(source)
  let result
  try {
    db.exec('CREATE TABLE items(id INTEGER); PRAGMA user_version=' + currentSchema)
    result = await createBackupService(db,paths,'1.0.0').createBackup({kind:'manual'})
  } finally { db.close() }
  rmSync(source)
  assert.equal(result.ok,true)
  assert.deepEqual(await history.listBackups(),{ok:true,data:[result.data]})
  const output = execFileSync(process.execPath,['scripts/aura-backup-history.mjs','--kind','manual','--status','complete'],
    {env:{...process.env,APPDATA:root},encoding:'utf8'})
  assert.ok(output.includes(result.data.id))
})

test('sorts all kinds by metadata timestamp and supports ascending order', async t => {
  const { pair, rows } = fixture(t)
  const kinds = ['automatic','upgrade','safety','manual']
  kinds.forEach((k,i) => pair(k,i+1))
  assert.deepEqual((await rows()).map(x=>x.kind), [...kinds].reverse())
  assert.deepEqual((await rows({order:'oldest'})).map(x=>x.kind),kinds)
})

test('inclusive date ranges combine with kind and status', async t => {
  const { pair, rows } = fixture(t)
  pair('manual',1)
  const {meta} = pair('manual',2)
  pair('safety',2)
  pair('manual',3)
  const selected = await rows({kind:'manual',status:'complete',from:meta.createdAt,to:meta.createdAt})
  assert.deepEqual(selected.map(x=>x.metadata),[meta])
})

test('unknown and malformed filters fail closed', async t => {
  const {history} = fixture(t)
  for (const filter of [null,[],{kind:'../'},{status:'ok'},{order:'abc'},{from:'invalid'},
    {to:'2026-12-02T00:00:00.000Z',from:'2026-12-03T00:00:00.000Z'},{path:'abc'}]) {
    assert.deepEqual(await history.getHistory(filter),{ok:false,code:'INVALID_INPUT'})
  }
})

test('groups partial files and identifies both kinds of orphan without deleting anything', async t => {
  const { pair, rows, paths, history } = fixture(t)
  rmSync(pair('automatic').database)
  rmSync(pair('manual').metadata)
  const p = paths.newBackup({kind:'safety'})
  writeFileSync(p.partialDatabase,'pending')
  writeFileSync(p.partialMetadata,'pending')
  const incomplete = await rows({status:'incomplete'})
  assert.deepEqual(incomplete.map(x=>x.reason).sort(),['MISSING_DATABASE','MISSING_METADATA','PARTIAL_ONLY'])
  assert.equal(readFileSync(p.partialDatabase,'utf8'),'pending')
  assert.deepEqual(await history.listBackups(),{ok:true,data:[]})
})

test('published pair with temporary remnants is shown once', async t => {
  const { pair, rows } = fixture(t)
  const p = pair()
  writeFileSync(p.partialMetadata,'pending')
  assert.equal((await rows()).length,1)
  const [entry] = await rows()
  assert.equal(entry.status,'complete')
  assert.equal(entry.hasPartial,true)
})

test('bad metadata, unsupported format, oversized metadata and size mismatch are isolated', async t => {
  const { pair, rows, history } = fixture(t)
  const good = pair()
  writeFileSync(pair().metadata,'{')
  writeFileSync(pair().metadata,' '.repeat(17000))
  writeFileSync(pair().database,'longer')
  const bad = pair()
  writeFileSync(bad.metadata,JSON.stringify({...bad.meta,formatVersion:2}))
  assert.deepEqual((await rows({status:'invalid'})).map(x=>x.reason).sort(),
    ['INVALID_METADATA','INVALID_METADATA','SIZE_MISMATCH','UNSUPPORTED_FORMAT'])
  assert.deepEqual((await history.listBackups()).data,[good.meta])
})

test('duplicate database ID in a different directory remains visible under filtering', async t => {
  const {pair,paths,rows} = fixture(t)
  const {meta} = pair()
  writeFileSync(join(paths.directories.automatic,'other-'+meta.id+'.db'),'demo')
  assert.equal((await rows({kind:'manual'}))[0].reason,'DUPLICATE_ID')
})

test('unsafe file and misplaced pair never count as complete', async t => {
  const {pair,paths,rows} = fixture(t)
  const a = pair()
  rmSync(a.metadata)
  mkdirSync(a.metadata)
  const b = pair()
  for (const f of [b.database,b.metadata]) renameSync(f,join(paths.directories.safety,basename(f)))
  assert.deepEqual((await rows()).map(x=>x.reason).sort(),['INVALID_NAME','UNSAFE_FILE'])
})

test('storage errors do not produce a misleading empty list', async t => {
  const {paths,history} = fixture(t)
  rmSync(paths.directories.upgrade,{recursive:true})
  assert.deepEqual(await history.getHistory(),{ok:false,code:'STORAGE_UNAVAILABLE'})
})
