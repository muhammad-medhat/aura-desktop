import test from 'node:test'
import assert from 'node:assert/strict'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { migrations, CURRENT_SCHEMA_VERSION as currentSchema } from '../scripts/aura-validation-migrations.mjs'
import { createBackupPaths } from '../src/main/backup/backupPaths.ts'
import { createBackupService } from '../src/main/backup/backupService.ts'
import { createBackupHistory } from '../src/main/backup/backupHistory.ts'
import { createBackupValidator, parseMetadata } from '../src/main/backup/backupValidation.ts'
import { createBackupRetention } from '../src/main/backup/backupRetention.ts'
import { createBackupScheduler,latestDue } from '../src/main/backup/backupScheduler.ts'

const days = [0,1,2,3,4,5,6]
const daily = {enabled:true,times:['20:00'],weekdays:days}
const local = (day,hour,minute=0) => new Date(2026,0,day,hour,minute)
const fullDay = {...daily,times:['00:00']}

function fixture(t,setup=true) {
  const root=mkdtempSync(join(tmpdir(),'aura-schedule-'))
  const paths=createBackupPaths(root)
  paths.ensureDirectories()
  const db=new DatabaseSync(join(root,'sample.db'))
  const instances=[]
  t.after(async()=>{
    for(const s of instances) await s.stop()
    db.close()
    rmSync(root,{recursive:true,force:true,maxRetries:3})
  })
  for (const m of migrations) db.exec(m.sql)
  db.exec('PRAGMA user_version=' + currentSchema)
  if (setup) db.exec("INSERT INTO settings VALUES('setup.admin_created','1')")
  const history=createBackupHistory(paths,parseMetadata)
  const validator=createBackupValidator(paths,migrations)
  const writer=createBackupService(db,paths,'1.0.0')
  const retention=createBackupRetention(paths,history,validator,{automatic:1})
  const make=(overrides={})=>{
    const s=createBackupScheduler({db,paths,history,writer,validator,retention,edition:'standard',...overrides})
    instances.push(s)
    return s
  }
  const count=()=>readdirSync(paths.directories.automatic).filter(n=>n.endsWith('.db')).length
  return {make,paths,db,history,validator,retention,writer,count}
}

test('daily boundary and previous week use local calendar time',()=>{
  assert.equal(latestDue(daily,local(2,19,59),local(2,0).getTime()),null)
  assert.deepEqual(latestDue(daily,local(2,20),0),local(2,20))
  assert.deepEqual(latestDue({...daily,weekdays:[local(9,0).getDay()]},local(9,19),0),local(2,20))
  assert.deepEqual(latestDue({...daily,times:['08:00','13:00','20:00']},local(2,19),0),local(2,13))
})

test('no job before setup or inside a transaction',async t=>{
  const {make,db,count}=fixture(t,false)
  const s=make()
  assert.equal((await s.checkNow()).status,'setup')
  db.exec('BEGIN IMMEDIATE')
  assert.equal((await s.checkNow()).status,'busy')
  db.exec('ROLLBACK')
  assert.equal(count(),0)
})

test('first start before scheduled time waits and fires once at the boundary',async t=>{
  const {make,count}=fixture(t)
  let clock=local(2,19,59)
  const s=make({now:()=>clock})
  assert.equal((await s.checkNow()).status,'waiting')
  clock=local(2,20)
  assert.equal((await s.checkNow()).status,'created')
  assert.equal((await s.checkNow()).status,'covered')
  assert.equal(count(),1)
})

test('after several missed days only the most recent due slot is filled',async t=>{
  const {make,count}=fixture(t)
  const initial=make({now:()=>local(2,14)})
  await initial.checkNow()
  await initial.stop()
  const next=make({now:()=>local(6,10)})
  const result=await next.checkNow()
  assert.equal(result.dueAt,local(5,20).toISOString())
  assert.equal(count(),1)
})

test('restart verifies existing automatic backup without creating another',async t=>{
  const {make,count}=fixture(t)
  const s=make()
  s.configure(fullDay)
  assert.equal((await s.checkNow()).status,'created')
  await s.stop()
  const next=make()
  assert.deepEqual(next.getSchedule(),fullDay)
  assert.equal((await next.checkNow()).status,'covered')
  assert.equal(count(),1)
})

test('manual backup does not suppress daily backup',async t=>{
  const {make,writer,count}=fixture(t)
  await writer.createBackup({kind:'manual'})
  const s=make()
  s.configure(fullDay)
  assert.equal((await s.checkNow()).status,'created')
  assert.equal(count(),1)
})

test('same-size damaged snapshot is detected on restart',async t=>{
  const {make,writer,paths,count}=fixture(t)
  const saved=await writer.createBackup({kind:'automatic'})
  const dir=paths.directories.automatic
  writeFileSync(join(dir,readdirSync(dir).find(n=>n.endsWith('.db'))),Buffer.alloc(saved.data.sizeBytes))
  const s=make()
  s.configure(fullDay)
  assert.equal((await s.checkNow()).status,'created')
  assert.equal(count(),2)
})

test('configuration persists, disabled means no checks and invalid settings fail closed',async t=>{
  const {db,make,count}=fixture(t)
  const a=make()
  a.configure({...daily,enabled:false})
  assert.equal((await make().checkNow()).status,'disabled')
  db.exec("UPDATE settings SET value='invalid' WHERE key='backup.schedule.v1'")
  assert.equal((await a.checkNow()).code,'INVALID_SCHEDULE')
  assert.equal(count(),0)
})

test('rejects duplicate hours, malformed times and out-of-range weekdays',t=>{
  const s=fixture(t).make()
  for (const patch of [{times:[]},{times:['24:00']},{times:['2:30']},{times:['13:60']},
      {times:['12:00','12:00']},{weekdays:[7]},{weekdays:[]},{weekdays:[0,0]},{enabled:1}]) {
    assert.throws(()=>s.configure({...daily,...patch}),/INVALID_SCHEDULE/)
  }
})

test('custom Pro schedules and Standard fallback preserve the stored choice',t=>{
  const {make}=fixture(t)
  const pro=make({edition:'pro'})
  const custom={enabled:true,times:['09:00','19:00'],weekdays:[0,1,2,3,4]}
  assert.throws(()=>make().configure(custom),/FEATURE_UNAVAILABLE/)
  pro.configure(custom)
  assert.deepEqual(make().getSchedule(),daily)
  assert.deepEqual(make({edition:'pro'}).getSchedule(),custom)
})

test('Pro multiple slots and weekday rules work in one running app',async t=>{
  const {make,count}=fixture(t)
  let clock=local(4,8)
  const s=make({edition:'pro',now:()=>clock})
  s.configure({enabled:true,times:['09:00','17:00'],weekdays:[0]})
  assert.equal((await s.checkNow()).status,'waiting')
  clock=local(4,10)
  assert.equal((await s.checkNow()).status,'created')
  clock=local(4,18)
  assert.equal((await s.checkNow()).status,'created')
  clock=local(5,18)
  assert.equal((await s.checkNow()).status,'covered')
  assert.equal(count(),2)
})

test('startup, repeated start and concurrent checks share one operation',async t=>{
  const {make,count}=fixture(t)
  const s=make()
  s.configure(fullDay)
  s.start()
  s.start()
  const a=s.checkNow()
  assert.equal(a,s.checkNow())
  assert.equal((await a).status,'created')
  await s.stop()
  assert.equal((await s.checkNow()).status,'stopped')
  assert.equal(count(),1)
})

test('recovery state, interrupted restore and retention locks block the writer',async t=>{
  const {make,paths,count}=fixture(t)
  for(const path of [paths.restoreState,join(paths.staging,'restore-test'),join(dirname(paths.restoreState),'retention.lock')]){
    mkdirSync(path)
    assert.equal((await make().checkNow()).code,'RECOVERY_REQUIRED')
    rmSync(path,{recursive:true})
  }
  assert.equal(count(),0)
})

test('failed writes back off before retry and do not call retention',async t=>{
  const {make,writer}=fixture(t)
  let clock=local(2,21)
  let calls=0
  const s=make({now:()=>clock,writer:{createBackup:async req=>++calls===1 ?
    {ok:false,code:'INSUFFICIENT_SPACE'} : writer.createBackup(req)}})
  assert.equal((await s.checkNow()).code,'INSUFFICIENT_SPACE')
  assert.equal((await s.checkNow()).status,'retry-later')
  clock=local(2,21,2)
  assert.equal((await s.checkNow()).status,'created')
  assert.equal(calls,2)
})

test('retention is skipped if validation fails',async t=>{
  const {make}=fixture(t)
  let previewed=false
  const s=make({validator:{validateBackup:async()=>({ok:false,code:'INVALID_DATABASE'})},
    retention:{preview:async()=>{previewed=true}}})
  s.configure(fullDay)
  assert.equal((await s.checkNow()).code,'INVALID_DATABASE')
  assert.equal(previewed,false)
})

for (const mode of ['preview','apply']) {
  test('retention '+mode+' handles excess automatic snapshots using the real service',async t=>{
    const {make,count,writer,paths}=fixture(t)
    const saved=await writer.createBackup({kind:'automatic'})
    assert.equal(saved.ok,true)
    const manual=await writer.createBackup({kind:'manual'})
    assert.equal(manual.ok,true)
    const tomorrow=new Date()
    tomorrow.setDate(tomorrow.getDate()+1)
    const s=make({now:()=>tomorrow,cleanup:mode})
    s.configure(fullDay)
    const result=await s.checkNow()
    assert.equal(result.status,'created')
    assert.equal(result.eligible,1)
    assert.equal(result.cleanup,mode==='apply'?'applied':'preview')
    assert.equal(count(),mode==='apply'?1:2)
    assert.equal(readdirSync(paths.directories.manual).length,2)
  })
}

test('retention failure never causes a duplicate successful backup',async t=>{
  const {make,count}=fixture(t)
  const s=make({retention:{preview:async()=>({ok:false,code:'BUSY'})}})
  s.configure(fullDay)
  assert.equal((await s.checkNow()).cleanup,'deferred')
  assert.equal((await s.checkNow()).status,'covered')
  assert.equal(count(),1)
})

test('shutdown waits for an active write and skips cleanup',async t=>{
  const {make,writer}=fixture(t)
  let release,notify
  const started=new Promise(r=>{notify=r})
  const gate=new Promise(r=>{release=r})
  const s=make({writer:{async createBackup(req){notify();await gate;return writer.createBackup(req)}}})
  s.configure(fullDay)
  const creating=s.checkNow()
  await started
  let drained=false
  const stopping=s.stop().then(()=>{drained=true})
  await Promise.resolve()
  assert.equal(drained,false)
  release()
  await stopping
  assert.equal((await creating).cleanup,'deferred')
  assert.equal(drained,true)
})

test('scheduled cleanup refuses a mixed-category plan even when apply is enabled',async t=>{
  const {make}=fixture(t)
  let applied=false
  const retention={preview:async()=>({ok:true,data:{entries:[{action:'remove',kind:'safety',id:'other'}]}}),
    apply:async()=>{applied=true}}
  const s=make({retention,cleanup:'apply'})
  s.configure(fullDay)
  assert.equal((await s.checkNow()).cleanup,'deferred')
  assert.equal(applied,false)
})

test('a backward clock change does not repeat an already covered slot',async t=>{
  const {make,count}=fixture(t)
  let clock=local(2,21)
  const s=make({now:()=>clock})
  assert.equal((await s.checkNow()).status,'created')
  clock=local(2,20,5)
  assert.equal((await s.checkNow()).status,'covered')
  assert.equal(count(),1)
})

test('recovery beginning during discovery prevents a scheduled write',async t=>{
  const {make,paths,count}=fixture(t)
  const s=make({history:{getHistory:async()=>{
    writeFileSync(paths.restoreState,'{}')
    return {ok:true,data:[]}
  }}})
  s.configure(fullDay)
  assert.equal((await s.checkNow()).status,'busy')
  assert.equal(count(),0)
})
