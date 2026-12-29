import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { migrations, CURRENT_SCHEMA_VERSION as currentSchema } from '../scripts/aura-validation-migrations.mjs'
import { createBackupPaths } from '../src/main/backup/backupPaths.ts'
import { createBackupService } from '../src/main/backup/backupService.ts'
import { createBackupValidator } from '../src/main/backup/backupValidation.ts'
import { createBackupRestoreService } from '../src/main/backup/backupRestore.ts'

function seed(file,version,value,admin=true,wal=false) {
  const db = new DatabaseSync(file)
  try {
    if (wal) db.exec('PRAGMA journal_mode=WAL')
    for (const m of migrations.slice(0,version)) db.exec(m.sql)
    db.exec('PRAGMA user_version='+version)
    db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('test.value',?)").run(value)
    if (admin) db.exec(`
      INSERT INTO users(role_id,username,display_name,password_hash)
      SELECT id,'test','Test','fake-test-hash' FROM roles WHERE code='admin';
      INSERT INTO settings VALUES('setup.admin_created','1');
    `)
  } finally {db.close()}
}
function read(file) {
  const db = new DatabaseSync(file)
  try {
    return {
      value:db.prepare("SELECT value FROM settings WHERE key='test.value'").get().value,
      schema:db.prepare('PRAGMA user_version').get().user_version,
      journal:db.prepare('PRAGMA journal_mode').get().journal_mode,
      integrity:db.prepare('PRAGMA integrity_check').get().integrity_check
    }
  } finally { db.close() }
}
async function fixture(t,{version=currentSchema,admin=true,wal=true}={}) {
  const root = fs.mkdtempSync(join(tmpdir(),'aura-restore-'))
  t.after(()=>fs.rmSync(root,{recursive:true,force:true,maxRetries:3}))
  const paths = createBackupPaths(root)
  paths.ensureDirectories()
  fs.mkdirSync(join(root,'database'))
  const live = join(root,'database','aura-pos.db')
  seed(live,currentSchema,'current',true,wal)
  const file = join(root,'sample.db')
  seed(file,version,'previous',admin)
  const db = new DatabaseSync(file)
  let saved
  try {
    saved = await createBackupService(db,paths,'1.0.0').createBackup({kind:'manual'})
  } finally { db.close() }
  assert.equal(saved.ok,true)
  const request = {backupId:saved.data.id,confirmed:true}
  const manual = join(paths.directories.manual,fs.readdirSync(paths.directories.manual).find(n=>n.endsWith('.db')))
  const make = (overrides={}) => createBackupRestoreService({
    paths, appVersion:'1.0.0', migrations, createBackupValidator, createBackupService,...overrides
  })
  const service=make()
  const restore=()=>service.restoreOffline(request)
  const clean=()=>{
    assert.equal(fs.existsSync(paths.restoreState),false)
    assert.deepEqual(fs.readdirSync(paths.staging),[])
  }
  return {root,live,paths,manual,service,make,request,restore,clean}
}

for (const wal of [true,false]) {
  test('verified restore and safety copy preserve '+(wal?'WAL':'DELETE')+' mode',async t=>{
    const {live,manual,paths,restore,clean,service}=await fixture(t,{wal})
    const before=fs.readFileSync(manual)
    const result=await restore()
    assert.equal(result.ok,true,JSON.stringify(result))
    assert.equal(result.data.status,'completed')
    assert.deepEqual(read(live),{value:'previous',schema:currentSchema,journal:wal?'wal':'delete',integrity:'ok'})
    const safetyId=result.data.safetyBackupId
    assert.equal((await service.previewRestore(safetyId)).ok,true)
    const safety=join(paths.directories.safety,fs.readdirSync(paths.directories.safety).find(n=>n.endsWith(safetyId+'.db')))
    assert.equal(read(safety).value,'current')
    assert.deepEqual(fs.readFileSync(manual),before)
    clean()
  })
}

test('migration changes the staged database only',async t=>{
  const {restore,live,manual,clean}=await fixture(t,{version:11})
  assert.equal((await restore()).ok,true)
  assert.equal(read(live).schema,currentSchema)
  assert.equal(read(manual).schema,11)
  clean()
})
test('missing active administrator cannot lock the owner out',async t=>{
  const {restore,live,clean}=await fixture(t,{admin:false})
  assert.equal((await restore()).code,'INVALID_DATABASE')
  assert.equal(read(live).value,'current')
  clean()
})
test('confirmation, ID and extra fields are checked before side effects',async t=>{
  const {service,request,paths,clean}=await fixture(t)
  for (const input of [null,{}, {...request,confirmed:false},{...request,path:'x'},{...request,backupId:'../'}]) {
    assert.equal((await service.restoreOffline(input)).code,'INVALID_INPUT')
  }
  assert.deepEqual(fs.readdirSync(paths.directories.safety),[])
  clean()
})
test('altered backup is rejected before touching the shop',async t=>{
  const {restore,live,manual,clean}=await fixture(t)
  const original=fs.readFileSync(live)
  fs.appendFileSync(manual,'bad')
  assert.equal((await restore()).code,'CHECKSUM_MISMATCH')
  assert.deepEqual(fs.readFileSync(live),original)
  clean()
})
test('pre-existing recovery or retention work is never overwritten',async t=>{
  const {restore,paths,clean}=await fixture(t)
  fs.writeFileSync(paths.restoreState,'preserve')
  assert.equal((await restore()).code,'RECOVERY_REQUIRED')
  assert.equal(fs.readFileSync(paths.restoreState,'utf8'),'preserve')
  fs.unlinkSync(paths.restoreState)
  const lock=join(dirname(paths.restoreState),'retention.lock')
  fs.mkdirSync(lock)
  assert.equal((await restore()).code,'BUSY')
  fs.rmdirSync(lock)
  clean()
})
test('missing live file is never created by a restore',async t=>{
  const {restore,live,clean}=await fixture(t)
  fs.unlinkSync(live)
  assert.equal((await restore()).ok,false)
  assert.equal(fs.existsSync(live),false)
  clean()
})
test('safety creation failure prevents replacement',async t=>{
  const {make,request,live,clean}=await fixture(t)
  const s=make({createBackupService:()=>({createBackup:async()=>({ok:false,code:'INSUFFICIENT_SPACE'})})})
  assert.equal((await s.restoreOffline(request)).code,'SAFETY_BACKUP_FAILED')
  assert.equal(read(live).value,'current')
  clean()
})
test('a damaged fresh safety backup prevents replacement',async t=>{
  const {make,request,live,paths,clean}=await fixture(t)
  const s=make({createBackupService:(...args)=>({createBackup:async input=>{
    const result=await createBackupService(...args).createBackup(input)
    const file=fs.readdirSync(paths.directories.safety).find(n=>n.endsWith('.db'))
    fs.appendFileSync(join(paths.directories.safety,file),'bad')
    return result
  }})})
  assert.equal((await s.restoreOffline(request)).code,'SAFETY_BACKUP_FAILED')
  assert.equal(read(live).value,'current')
  clean()
})
test('two parallel requests cannot replace the database twice',async t=>{
  const {restore,clean}=await fixture(t)
  const first=restore()
  const second=await restore()
  assert.equal((await first).ok,true)
  assert.equal(second.code,'BUSY')
  clean()
})
test('an open WAL writer prevents replacement without losing its sale',async t=>{
  const {restore,live,clean}=await fixture(t)
  const writer=new DatabaseSync(live)
  try {
    writer.exec("BEGIN IMMEDIATE; UPDATE settings SET value='new sale' WHERE key='test.value'")
    assert.equal((await restore()).ok,false)
    writer.exec('COMMIT')
  } finally {writer.close()}
  assert.equal(read(live).value,'new sale')
  clean()
})

// Simulate a Windows rename failure, bad installed bytes and a failed rollback.
// Only intercept the exact disposable database path for the duration of each test.
for (const scenario of ['locked','damaged','rollback-locked']) {
  test('replacement fault: '+scenario,async t=>{
    const {restore,live,paths,clean}=await fixture(t)
    const originalRename=fs.renameSync
    let attempts=0
    let result
    try {
      fs.renameSync=(src,dst)=>{
        if (dst!==live) return originalRename(src,dst)
        attempts++
        if (scenario==='locked' || (scenario==='rollback-locked' && attempts===2)) {
          throw Object.assign(new Error('locked'),{code:'EPERM'})
        }
        originalRename(src,dst)
        if (attempts===1) fs.appendFileSync(dst,'damaged')
      }
      syncBuiltinESMExports()
      result=await restore()
    } finally { fs.renameSync=originalRename; syncBuiltinESMExports() }
    assert.equal(attempts,scenario==='locked'?1:2)
    if (scenario==='rollback-locked') {
      assert.equal(result.code,'RECOVERY_REQUIRED')
      const state=JSON.parse(fs.readFileSync(paths.restoreState,'utf8'))
      assert.equal(state.phase,'replaced')
      assert.ok(state.safetyBackupId)
      assert.equal(read(join(paths.staging,'restore-'+state.operationId,'original.db')).value,'current')
      assert.equal((await restore()).code,'RECOVERY_REQUIRED')
    } else {
      assert.equal(result.code,'RESTORE_FAILED')
      assert.equal(read(live).value,'current')
      clean()
    }
  })
}
test('staged bytes changed during safety backup prevent replacement',async t=>{
  const {make,request,live,paths,clean}=await fixture(t)
  const s=make({createBackupService:(...args)=>({createBackup:async input=>{
    const result=await createBackupService(...args).createBackup(input)
    const work=fs.readdirSync(paths.staging).find(name=>name.startsWith('restore-'))
    fs.appendFileSync(join(paths.staging,work,'candidate.db'),'changed')
    return result
  }})})
  assert.equal((await s.restoreOffline(request)).code,'CHECKSUM_MISMATCH')
  assert.equal(read(live).value,'current')
  clean()
})

test('an idle connection with an outstanding WAL is never detached',async t=>{
  const {restore,live,clean}=await fixture(t)
  const open=new DatabaseSync(live)
  try {
    open.exec("UPDATE settings SET value='outstanding' WHERE key='test.value'")
    assert.equal((await restore()).code,'BUSY')
  } finally {open.close()}
  assert.equal(read(live).value,'outstanding')
  clean()
})
