import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, mkdirSync, rmSync, readdirSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createBackupPaths } from '../src/main/backup/backupPaths.ts'
import { createBackupService } from '../src/main/backup/backupService.ts'
import { createBackupValidator } from '../src/main/backup/backupValidation.ts'
import { runProtectedUpgrade } from '../src/main/backup/preUpgrade.ts'
import { migrations, CURRENT_SCHEMA_VERSION as currentSchema } from '../scripts/aura-validation-migrations.mjs'

const version = db=>db.prepare('PRAGMA user_version').get().user_version
const read = db=>db.prepare("SELECT value FROM settings WHERE key='test'").get().value
const previousSchema = currentSchema - 1
function fixture(t,n=previousSchema,mode='WAL') {
  const root=mkdtempSync(join(tmpdir(),'aura-upgrade-'))
  const paths=createBackupPaths(root)
  paths.ensureDirectories()
  const file=join(root,'sample.db')
  const state=join(dirname(paths.restoreState),'upgrade-state.json')
  const db=new DatabaseSync(file)
  t.after(()=>{
    if (db.isOpen) db.close()
    rmSync(root,{recursive:true,force:true,maxRetries:3})
  })
  db.exec('PRAGMA journal_mode='+mode+'; PRAGMA foreign_keys=ON; PRAGMA synchronous=NORMAL')
  for (const m of migrations.slice(0,n)) db.exec(m.sql)
  db.exec('PRAGMA user_version='+n)
  if(n) db.exec("INSERT INTO settings VALUES ('test','shop data')")
  const opts={paths,migrations,appVersion:'1.0.0',createBackupService,createBackupValidator}
  const run=(extra={})=>runProtectedUpgrade(db,{...opts,...extra})
  const files=()=>readdirSync(paths.directories.upgrade)
  return {root,db,paths,file,state,run,opts,files}
}

test('fresh install migrates without a meaningless empty backup',async t=>{
  const {db,run,files}=fixture(t,0)
  assert.equal((await run()).status,'initialized')
  assert.equal(version(db),currentSchema)
  assert.deepEqual(files(),[])
})
test('current schema skips the backup and all pending work',async t=>{
  const {run,files}=fixture(t,currentSchema)
  assert.equal((await run()).status,'current')
  assert.deepEqual(files(),[])
})
for (const mode of ['WAL','DELETE']) {
  test(mode+' version 11 to current independently verifies the recoverable snapshot',async t=>{
    const {db,paths,run,files,state}=fixture(t,11,mode)
    const result=await run()
    assert.equal(result.status,'upgraded')
    assert.equal(version(db),currentSchema)
    assert.equal(db.prepare('PRAGMA synchronous').get().synchronous,1)
    assert.equal(read(db),'shop data')
    assert.equal(existsSync(state),false)
    assert.equal(files().length,2)
    const checked=await createBackupValidator(paths,migrations).validateBackup(result.backupId)
    assert.equal(checked.data.backup.schemaVersion,11)
    assert.equal(checked.data.requiresMigration,true)
    const backup=new DatabaseSync(join(paths.directories.upgrade,files().find(n=>n.endsWith('.db'))),{readOnly:true})
    try{
      assert.equal(version(backup),11)
      assert.equal(read(backup),'shop data')
      assert.equal(backup.prepare('SELECT count(*) AS n FROM expense_categories').get().n,0)
    }finally{backup.close()}
    assert.equal((await run()).status,'current')
    assert.equal(files().length,2)
  })
}
test('several pending migrations share one snapshot of the initial version',async t=>{
  const {run,db,files}=fixture(t,8)
  assert.equal((await run()).from,8)
  assert.equal(version(db),currentSchema)
  assert.equal(files().length,2)
  assert.ok(files().every(n=>n.includes('upgrade-v8-')))
})
test('future and unversioned nonempty shops fail closed',async t=>{
  const {run,db,files}=fixture(t)
  db.exec('PRAGMA user_version=' + (currentSchema + 1))
  await assert.rejects(run(),/NEWER_DATABASE/)
  db.exec('PRAGMA user_version=0')
  await assert.rejects(run(),/UNVERSIONED_DATABASE/)
  assert.equal(read(db),'shop data')
  assert.deepEqual(files(),[])
})
test('busy caller transaction stays intact',async t=>{
  const {db,run}=fixture(t)
  db.exec('BEGIN IMMEDIATE')
  await assert.rejects(run(),/DATABASE_BUSY/)
  assert.equal(db.isTransaction,true)
  db.exec('ROLLBACK')
})
test('backup failure prevents pending SQL and restores connection state',async t=>{
  const {db,run,state}=fixture(t)
  await assert.rejects(run({createBackupService:()=>({createBackup:async()=>({ok:false,code:'INSUFFICIENT_SPACE'})})}),/INSUFFICIENT_SPACE/)
  assert.equal(version(db),previousSchema)
  assert.equal(db.isTransaction,false)
  assert.equal(existsSync(state),false)
  assert.equal(db.prepare('PRAGMA synchronous').get().synchronous,1)
})
test('tampered output prevents migration',async t=>{
  const {db,run,files,paths}=fixture(t)
  await assert.rejects(run({createBackupService:(...args)=>({createBackup:async request=>{
    const saved=await createBackupService(...args).createBackup(request)
    writeFileSync(join(paths.directories.upgrade,files().find(n=>n.endsWith('.db'))),'damaged')
    return saved
  }})}),/CHECKSUM_MISMATCH/)
  assert.equal(version(db),previousSchema)
})
test('selected source cannot drift while the backup is created',async t=>{
  const {run,file,db}=fixture(t)
  const other=new DatabaseSync(file)
  let attempted=false
  try {
    await run({createBackupService:(...args)=>({createBackup:async req=>{
      attempted=true
      assert.throws(()=>other.exec("UPDATE settings SET value='racing' WHERE key='test'"),/locked|busy/i)
      return createBackupService(...args).createBackup(req)
    }})})
    assert.equal(attempted,true)
    assert.equal(read(db),'shop data')
  } finally {other.close()}
})
test('restore and retention locks prevent upgrades',async t=>{
  const {paths,run,files}=fixture(t)
  for (const marker of [paths.restoreState,join(dirname(paths.restoreState),'retention.lock')]) {
    mkdirSync(marker)
    await assert.rejects(run(),/RECOVERY_REQUIRED/)
    rmSync(marker,{recursive:true})
  }
  assert.deepEqual(files(),[])
})
test('data-dependent SQL error rolls back both DDL and DML and permits corrected retry',async t=>{
  const {db,run,state,files}=fixture(t)
  const broken={version:currentSchema,sql:"CREATE TABLE probe(id INTEGER); UPDATE settings SET value='bad'; INSERT INTO settings VALUES('test','duplicate')"}
  await assert.rejects(run({migrations:[...migrations.slice(0,previousSchema),broken]}),/UNIQUE/)
  assert.equal(version(db),previousSchema)
  assert.equal(read(db),'shop data')
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='probe'").get(),undefined)
  assert.equal(existsSync(state),true)
  assert.equal(files().length,2)
  const result=await run()
  assert.equal(result.recovered,true)
  assert.equal(files().length,4)
  assert.equal(version(db),currentSchema)
  assert.equal(existsSync(state),false)
})
test('migration SQL cannot commit independently',async t=>{
  const {db,run}=fixture(t)
  await assert.rejects(run({migrations:[...migrations.slice(0,previousSchema),{version:currentSchema,sql:"UPDATE settings SET value='bad'; COMMIT;"}]}))
  assert.equal(version(db),previousSchema)
  assert.equal(read(db),'shop data')
})
test('foreign key violations prevent a commit',async t=>{
  const {db,run}=fixture(t)
  const bad={version:currentSchema,sql:"PRAGMA defer_foreign_keys=ON; INSERT INTO users(role_id,username,display_name,password_hash) VALUES(123456,'bad','bad','test')"}
  await assert.rejects(run({migrations:[...migrations.slice(0,previousSchema),bad]}))
  assert.equal(version(db),previousSchema)
  assert.equal(db.prepare('SELECT count(*) AS n FROM users').get().n,0)
})
test('malformed receipt remains untouched',async t=>{
  const {state,run,files,db}=fixture(t)
  writeFileSync(state,'{')
  await assert.rejects(run(),/INVALID_UPGRADE_STATE/)
  assert.equal(readFileSync(state,'utf8'),'{')
  assert.equal(version(db),previousSchema)
  assert.deepEqual(files(),[])
})
test('a receipt with a missing snapshot requires recovery',async t=>{
  const {state,db,run}=fixture(t)
  writeFileSync(state,JSON.stringify({formatVersion:1,from:previousSchema,to:currentSchema,
    backupId:'00000000-1111-4000-8000-111111111111',sha256:'a'.repeat(64)}))
  await assert.rejects(run(),/BACKUP_NOT_FOUND/)
  assert.equal(version(db),previousSchema)
  assert.ok(existsSync(state))
})

const driver=`
import {DatabaseSync} from 'node:sqlite'
import {createBackupService} from './src/main/backup/backupService.ts'
import {createBackupPaths} from './src/main/backup/backupPaths.ts'
import {createBackupValidator} from './src/main/backup/backupValidation.ts'
import {runProtectedUpgrade} from './src/main/backup/preUpgrade.ts'
import {migrations} from './scripts/aura-validation-migrations.mjs'
const [root,file,point]=process.argv.slice(1)
const db=new DatabaseSync(file)
const exec=db.exec.bind(db)
db.exec=sql=>{
  if (sql==='COMMIT' && point==='before') process.exit(72)
  exec(sql)
  if (sql==='COMMIT' && point==='after') process.exit(72)
}
await runProtectedUpgrade(db,{paths:createBackupPaths(root),migrations,appVersion:'1.0.0',
  createBackupService,createBackupValidator})
process.exit(73)
`
for (const point of ['before','after']) {
  test('process exits immediately '+point+' commit',async t=>{
    const {root,file,db,opts,files,state}=fixture(t)
    db.close()
    const child=spawnSync(process.execPath,['--input-type=module','-e',driver,root,file,point],
      {timeout:30000,encoding:'utf8'})
    assert.equal(child.status,72,child.stderr)
    assert.ok(existsSync(state))
    const reopened=new DatabaseSync(file)
    try {
      assert.equal(version(reopened),point==='before'?previousSchema:currentSchema)
      const result=await runProtectedUpgrade(reopened,opts)
      assert.equal(result.recovered,true)
      assert.equal(result.status,point==='before'?'upgraded':'commit-confirmed')
      assert.equal(files().length,point==='before'?4:2)
      assert.equal(read(reopened),'shop data')
      assert.equal(version(reopened),currentSchema)
      assert.equal(existsSync(state),false)
    }finally{reopened.close()}
  })
}
