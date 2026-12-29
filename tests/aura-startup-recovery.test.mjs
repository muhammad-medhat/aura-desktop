import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID, createHash } from 'node:crypto'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { migrations, CURRENT_SCHEMA_VERSION as currentSchema } from '../scripts/aura-validation-migrations.mjs'
import { createBackupPaths } from '../src/main/backup/backupPaths.ts'
import { createBackupService } from '../src/main/backup/backupService.ts'
import { recoverBeforeStartup } from '../src/main/backup/startupRecovery.ts'

function migrate(db) {
  for (const m of migrations) db.exec(m.sql)
  db.exec('PRAGMA user_version=' + currentSchema)
}
function seed(file,value) {
  const db = new DatabaseSync(file)
  try {
    db.exec('PRAGMA journal_mode=WAL')
    migrate(db)
    db.exec("INSERT INTO users(role_id,username,display_name,password_hash) SELECT id,'test','Test','test' FROM roles WHERE code='admin'")
    db.prepare("INSERT INTO settings(key,value) VALUES('test',?)").run(value)
  } finally { db.close() }
}
function hash(file) { return createHash('sha256').update(fs.readFileSync(file)).digest('hex') }
function fixture(t) {
  const root=fs.mkdtempSync(join(tmpdir(),'aura-recovery-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:4}))
  const paths=createBackupPaths(root)
  paths.ensureDirectories()
  const dbDir=join(root,'database')
  fs.mkdirSync(dbDir)
  const live=join(dbDir,'aura-pos.db')
  const run=()=>recoverBeforeStartup(paths,migrate)
  return {root,paths,live,run}
}
function interrupted(t) {
  const f=fixture(t)
  const state={formatVersion:1,operationId:randomUUID(),backupId:randomUUID(),safetyBackupId:randomUUID(),
    phase:'replaced',schemaVersion:currentSchema}
  const work=join(f.paths.staging,'restore-'+state.operationId)
  fs.mkdirSync(work)
  const original=join(work,'original.db')
  seed(original,'today')
  seed(f.live,'yesterday')
  state.originalHash=hash(original)
  state.candidateHash=hash(f.live)
  const save=()=>fs.writeFileSync(f.paths.restoreState,JSON.stringify(state))
  save()
  return {...f,work,state,save,original}
}

// Run the production restore in a separate Node process. Exit immediately after
// a real filesystem transition so the restore finally block cannot run.
const crashDriver = `
import fs from 'node:fs'
import { join } from 'node:path'
import { syncBuiltinESMExports } from 'node:module'
import { migrations } from './scripts/aura-validation-migrations.mjs'
import { createBackupPaths } from './src/main/backup/backupPaths.ts'
import { createBackupService } from './src/main/backup/backupService.ts'
import { createBackupValidator } from './src/main/backup/backupValidation.ts'
import { createBackupRestoreService } from './src/main/backup/backupRestore.ts'
const [root,id,point]=process.argv.slice(1)
const paths=createBackupPaths(root)
const live=join(root,'database','aura-pos.db')
const service=createBackupRestoreService({paths,appVersion:'1.0.0',migrations,createBackupService,createBackupValidator})
const rename=fs.renameSync
fs.renameSync=(src,dst)=>{
  rename(src,dst)
  if (dst===live && point==='renamed') process.exit(83)
  if (dst===paths.restoreState && JSON.parse(fs.readFileSync(dst,'utf8')).phase===point) process.exit(83)
}
syncBuiltinESMExports()
const result=await service.restoreOffline({backupId:id,confirmed:true})
console.error(result)
process.exit(84)
`

for (const point of ['prepared','renamed','replaced','verified']) {
  test('abrupt process exit at '+point+' recovers once and preserves safety backup',async t=>{
    const {root,paths,live,run}=fixture(t)
    seed(live,'today')
    const before=hash(live)
    const source=join(root,'sample.db')
    seed(source,'yesterday')
    const db=new DatabaseSync(source)
    let saved
    try { saved=await createBackupService(db,paths,'1.0.0').createBackup({kind:'manual'}) }
    finally { db.close() }
    const child=spawnSync(process.execPath,['--input-type=module','-e',crashDriver,root,saved.data.id,point],
      {encoding:'utf8',timeout:30000})
    assert.equal(child.status,83,child.stderr)
    const state=JSON.parse(fs.readFileSync(paths.restoreState,'utf8'))
    assert.equal(state.originalHash,before)
    const expected=point==='verified'?'verified-restore':point==='prepared'?'original-preserved':'rolled-back'
    assert.deepEqual(run(),{ok:true,action:expected})
    assert.equal(hash(live),point==='verified'?state.candidateHash:before)
    assert.equal(fs.readdirSync(paths.directories.safety).length,2)
    assert.equal(fs.existsSync(paths.restoreState),false)
    assert.deepEqual(fs.readdirSync(paths.staging),[])
    assert.deepEqual(run(),{ok:true,action:'clean'})
  })
}

test('clean startup and fresh install skip migrations and never create the database',t=>{
  const {paths,live}=fixture(t)
  fs.rmdirSync(dirname(live))
  const check=()=>recoverBeforeStartup(paths,()=>{throw new Error('unexpected migration')})
  assert.equal(check().action,'clean')
  assert.equal(fs.existsSync(live),false)
  fs.mkdirSync(dirname(live))
  seed(live,'today')
  assert.equal(check().action,'clean')
})

test('missing live file with existing backups blocks accidental first run',t=>{
  const {paths,run,live}=fixture(t)
  fs.writeFileSync(join(paths.directories.manual,'aura-pos-manual-old.db'),'saved')
  assert.equal(run().reason,'UNKNOWN_LIVE_DATABASE')
  assert.equal(fs.existsSync(live),false)
})

test('preparing phase never promotes staged data',t=>{
  const {paths,live,run}=fixture(t)
  seed(live,'today')
  const before=hash(live)
  const state={formatVersion:1,operationId:randomUUID(),backupId:randomUUID(),safetyBackupId:'',
    phase:'preparing',originalHash:'',candidateHash:'',schemaVersion:currentSchema}
  fs.writeFileSync(paths.restoreState,JSON.stringify(state))
  assert.equal(run().action,'original-preserved')
  assert.equal(hash(live),before)
})

test('missing live file is restored from checked original',t=>{
  const {live,run,state}=interrupted(t)
  fs.unlinkSync(live)
  assert.equal(run().action,'rolled-back')
  assert.equal(hash(live),state.originalHash)
})
test('unknown live contents are never overwritten',t=>{
  const {live,paths,run}=interrupted(t)
  fs.appendFileSync(live,'changed')
  const value=hash(live)
  assert.equal(run().reason,'UNKNOWN_LIVE_DATABASE')
  assert.equal(hash(live),value)
  assert.ok(fs.existsSync(paths.restoreState))
})
test('missing or damaged rollback file blocks startup',t=>{
  const {original,live,run,state}=interrupted(t)
  fs.appendFileSync(original,'bad')
  assert.equal(run().reason,'ORIGINAL_UNAVAILABLE')
  fs.unlinkSync(original)
  assert.equal(run().reason,'ORIGINAL_UNAVAILABLE')
  assert.equal(hash(live),state.candidateHash)
})
test('corrupt marker or unsafe identifier preserves evidence',t=>{
  const {paths,run,state}=interrupted(t)
  for (const text of ['{','null',' '.repeat(9000),...[
    {phase:'unknown'},{operationId:'../test'},{path:'C:/test'},{originalHash:''},{formatVersion:2}
  ].map(change=>JSON.stringify({...state,...change}))]) {
    fs.writeFileSync(paths.restoreState,text)
    assert.equal(run().reason,'INVALID_STATE')
    assert.equal(fs.readFileSync(paths.restoreState,'utf8'),text)
  }
})
test('orphaned and conflicting work blocks startup',t=>{
  const {paths,run}=interrupted(t)
  fs.mkdirSync(join(paths.staging,'restore-other'))
  assert.equal(run().reason,'ORPHANED_RESTORE')
  fs.unlinkSync(paths.restoreState)
  assert.equal(run().reason,'ORPHANED_RESTORE')
})
test('journal and WAL sidecars are preserved',t=>{
  const {live,run,original}=interrupted(t)
  for(const file of [live+'-wal',live+'-shm',live+'-journal',original+'-wal']){
    fs.writeFileSync(file,'pending')
    assert.equal(run().reason,'JOURNAL_FILES_PRESENT')
    assert.equal(fs.readFileSync(file,'utf8'),'pending')
    fs.unlinkSync(file)
  }
})
test('matching checksum cannot authorize an invalid SQLite file',t=>{
  const {run,original,state,save}=interrupted(t)
  fs.writeFileSync(original,'bad sqlite')
  state.originalHash=hash(original)
  save()
  assert.equal(run().reason,'DATABASE_CHECK_FAILED')
})
test('schema mismatch blocks startup',t=>{
  const {run,state,save}=interrupted(t)
  state.schemaVersion=currentSchema + 1
  save()
  assert.equal(run().reason,'SCHEMA_MISMATCH')
})
test('a verified restore without active admin stays blocked',t=>{
  const {live,run,state,save}=interrupted(t)
  const db=new DatabaseSync(live)
  try {db.exec('UPDATE users SET is_active=0')} finally {db.close()}
  state.phase='verified'
  state.candidateHash=hash(live)
  save()
  assert.equal(run().reason,'DATABASE_CHECK_FAILED')
})
test('retention lock prevents replacement',t=>{
  const {paths,run}=interrupted(t)
  fs.mkdirSync(join(dirname(paths.restoreState),'retention.lock'))
  assert.equal(run().reason,'RECOVERY_BUSY')
})
test('hard-linked original cannot be used for replacement',t=>{
  const {root,original,run}=interrupted(t)
  fs.linkSync(original,join(root,'other.db'))
  assert.equal(run().reason,'UNSAFE_PATH')
})
for (const point of ['live','marker']) {
  test('retry after locked '+point+' rename is safe',t=>{
    const {live,paths,state,run}=interrupted(t)
    const rename=fs.renameSync
    try {
      fs.renameSync=(src,dst)=>{
        if (point==='live'?dst===live:src===paths.restoreState) throw new Error('locked')
        return rename(src,dst)
      }
      syncBuiltinESMExports()
      assert.equal(run().reason,'STORAGE_ERROR')
    } finally {fs.renameSync=rename;syncBuiltinESMExports()}
    assert.ok(fs.existsSync(paths.restoreState))
    assert.equal(run().ok,true)
    assert.equal(hash(live),state.originalHash)
    assert.equal(run().action,'clean')
  })
}

test('empty or non-SQLite shop files do not silently trigger setup',t=>{
  const {live,run}=fixture(t)
  for (const bytes of ['', 'This is not an Aura POS database']) {
    fs.writeFileSync(live,bytes)
    assert.equal(run().reason,'DATABASE_CHECK_FAILED')
    assert.equal(fs.readFileSync(live,'utf8'),bytes)
  }
})
test('normal startup leaves a legitimate live WAL to SQLite',t=>{
  const {live,run}=fixture(t)
  seed(live,'today')
  const db=new DatabaseSync(live)
  try {
    db.exec("INSERT INTO settings VALUES ('example','pending checkpoint')")
    const before=hash(live+'-wal')
    assert.equal(run().action,'clean')
    assert.equal(hash(live+'-wal'),before)
  } finally { db.close() }
})
