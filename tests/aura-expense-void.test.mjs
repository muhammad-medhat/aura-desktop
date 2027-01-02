import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {runMigrations} from '../src/main/database/migrate.ts'
import {createPolicy} from '../src/main/editionPolicy.ts'
import {createPermissionService} from '../src/main/services/permissionService.ts'
import {createExpenseRepository} from '../src/main/database/expenseRepository.ts'
import {mkdtempSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'

function shop(t,edition='pro',packaged=false,disk=false){
  const root=disk?mkdtempSync(join(tmpdir(),'aura-expenses-')):null
  const file=root?join(root,'test.db'):':memory:'
  const connections=[]
  t.after(()=>{
    for(const c of connections)if(c.isOpen)c.close()
    if(root)rmSync(root,{recursive:true,force:true,maxRetries:8,retryDelay:100})
  })
  function open(){
    const c=new DatabaseSync(file)
    connections.push(c)
    c.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0')
    return c
  }
  const db=open()
  runMigrations(db)
  db.exec(`INSERT INTO users(id,role_id,username,display_name,password_hash)
    SELECT 1,id,'owner','Owner','test' FROM roles WHERE code='admin';
    INSERT INTO users(id,role_id,username,display_name,password_hash)
    SELECT 2,id,'manager','Manager','test' FROM roles WHERE code='manager';
    INSERT INTO users(id,role_id,username,display_name,password_hash)
    SELECT 3,id,'cashier','Cashier','test' FROM roles WHERE code='cashier'`)
  const state={status:'authenticated',user:{id:1,role:'admin'}}
  const perms=createPermissionService({getStateForAuthorization:()=>state},createPolicy(packaged,edition))
  return {file,db,perms,state,open,...createExpenseRepository(db,perms)}
}
const ok=x=>{assert.equal(x.ok,true,JSON.stringify(x));return x.data}
const fail=(x,code='INVALID_INPUT')=>assert.deepEqual(x,{ok:false,code})
const draft={categoryId:1,expenseDate:'2024-02-29',amountMinor:1250,method:'cash',
  description:'  إيجار المحل  ',reference:null}
const rows=db=>db.prepare('SELECT * FROM expenses ORDER BY id').all()
import {Worker} from 'node:worker_threads'
import {randomUUID} from 'node:crypto'
import {hashPassword} from '../src/main/services/passwordService.ts'
const password=randomUUID()
const cancel={id:1,reason:'  إيصال مكرر  '}
const totals=db=>db.prepare('SELECT * FROM expense_daily_totals ORDER BY expense_date,category_id,method').all()
function rejected(r,input,code){
  const before=rows(r.db),daily=totals(r.db)
  fail(r.voidExpense(input),code)
  assert.deepEqual(rows(r.db),before)
  assert.deepEqual(totals(r.db),daily)
  assert.equal(r.db.isTransaction,false)
}
test('manager void preserves the recorded expense and both employee identities',t=>{
  const r=shop(t)
  const original=ok(r.record({...draft,reference:'RENT-1'}))
  r.state.user={id:2,role:'manager'}
  const saved=ok(r.voidExpense(cancel))
  assert.deepEqual({...saved,voidInfo:null},original)
  assert.deepEqual(saved.voidInfo.by,{id:2,displayName:'Manager'})
  assert.equal(saved.voidInfo.reason,'إيصال مكرر')
  assert.match(saved.voidInfo.at,/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/)
  assert.deepEqual(ok(r.get(1)),saved)
  assert.deepEqual(ok(r.history()).items,[])
  assert.deepEqual(ok(r.history({status:'voided',search:'مكرر',employeeId:1})).items,[saved])
  assert.deepEqual(totals(r.db),[])
})
test('only the original date, category and payment bucket changes',t=>{
  const r=shop(t)
  for(const patch of [{},{amountMinor:45},{categoryId:2},{method:'card'},{expenseDate:'2025-02-28'}])
    ok(r.record({...draft,...patch}))
  const expected=totals(r.db)
  expected.find(x=>x.category_id===1 && x.method==='cash' && x.expense_date===draft.expenseDate).total_minor=45
  ok(r.voidExpense(cancel))
  assert.deepEqual(totals(r.db),expected)
  assert.equal(rows(r.db).length,5)
})
test('a corrective void can bring a total back inside safe integer range',t=>{
  const r=shop(t)
  ok(r.record({...draft,amountMinor:Number.MAX_SAFE_INTEGER}))
  ok(r.record(draft))
  ok(r.voidExpense(cancel))
  assert.equal(totals(r.db)[0].total_minor,1250)
})
test('duplicate void never overwrites reason, attribution or date',t=>{
  const r=shop(t)
  ok(r.record(draft));ok(r.voidExpense(cancel))
  r.state.user={id:2,role:'manager'}
  rejected(r,{id:1,reason:'Replaced'},'ALREADY_VOIDED')
  assert.throws(()=>r.db.exec('DELETE FROM expenses'))
  assert.throws(()=>r.db.exec('UPDATE expenses SET voided_at=NULL,voided_by=NULL,void_reason=NULL'))
})
test('mandatory reason, strict ID, extra fields and accessor protection',t=>{
  const r=shop(t)
  ok(r.record(draft))
  for(const reason of [null,42,'',' ','ـ','\u200b','\u0301','wrong\namount','x'.repeat(501)])
    rejected(r,{id:1,reason},'INVALID_REASON')
  for(const bad of [null,{id:1},{...cancel,id:0},{...cancel,id:1.5},{...cancel,voidedBy:1},
    {...cancel,voidedAt:'today'},{...cancel,amountMinor:1}])rejected(r,bad,'INVALID_INPUT')
  let called=false
  rejected(r,{id:1,get reason(){called=true;return 'x'}},'INVALID_INPUT')
  assert.equal(called,false)
  rejected(r,{...cancel,id:999},'NOT_FOUND')
  ok(r.voidExpense({id:1,reason:'س'.repeat(500)}))
})
test('archived categories and disabled original recorders remain correctable',t=>{
  const r=shop(t)
  const saved=ok(r.record(draft))
  ok(r.setCategoryActive({expected:saved.category,active:false}))
  r.state.user={id:2,role:'manager'}
  r.db.exec('UPDATE users SET is_active=0 WHERE id=1')
  const result=ok(r.voidExpense(cancel))
  assert.equal(result.category.active,false)
  assert.equal(result.recordedBy.id,1)
  assert.equal(result.voidInfo.by.id,2)
})
test('edition, role, session and employee checks protect cancellation',t=>{
  for(const r of [shop(t,'standard'),shop(t,'pro',true)])rejected(r,cancel,'FORBIDDEN')
  const r=shop(t)
  ok(r.record(draft))
  r.state.status='locked';rejected(r,cancel,'FORBIDDEN')
  r.state.status='authenticated';r.state.user={id:3,role:'cashier'};rejected(r,cancel,'FORBIDDEN')
  r.state.user={id:1,role:'admin'}
  r.db.exec('UPDATE users SET must_change_password=1 WHERE id=1')
  rejected(r,cancel,'FORBIDDEN')
})
test('changed login after update restores the expense and total',t=>{
  const r=shop(t);ok(r.record(draft))
  r.db.function('relogin',()=>{r.state.user={...r.state.user};return 1})
  r.db.exec('CREATE TEMP TRIGGER changed AFTER UPDATE ON expenses BEGIN SELECT relogin(); END')
  rejected(r,cancel,'FORBIDDEN')
})
test('unexpected second deduction fails reconciliation and rolls back both changes',t=>{
  const r=shop(t);ok(r.record(draft));ok(r.record(draft))
  r.db.exec(`CREATE TEMP TRIGGER fault AFTER UPDATE ON expenses WHEN NEW.id=1 BEGIN
    UPDATE expenses SET voided_by=1,voided_at=CURRENT_TIMESTAMP,void_reason='extra' WHERE id=2; END`)
  rejected(r,cancel,'FAILED')
})
test('deferred commit failure is invisible to another connection and permits retry',t=>{
  const r=shop(t,'pro',false,true)
  ok(r.record(draft))
  const reader=r.open(),before=rows(reader)
  r.db.exec(`CREATE TABLE broken(id INTEGER REFERENCES expenses(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TEMP TRIGGER fault AFTER UPDATE ON expenses BEGIN INSERT INTO broken VALUES(-1); END`)
  rejected(r,cancel,'FAILED')
  assert.deepEqual(rows(reader),before)
  r.db.exec('DROP TRIGGER fault')
  ok(r.voidExpense(cancel))
  assert.deepEqual(totals(reader),[])
  assert.deepEqual(reader.prepare('PRAGMA foreign_key_check').all(),[])
})
test('busy writers preserve caller transactions',t=>{
  const r=shop(t,'pro',false,true)
  ok(r.record(draft))
  const other=createExpenseRepository(r.open(),r.perms)
  r.db.exec('BEGIN IMMEDIATE')
  fail(r.voidExpense(cancel),'BUSY')
  fail(other.voidExpense(cancel),'BUSY')
  assert.ok(r.db.isTransaction)
  r.db.exec('ROLLBACK')
  ok(other.voidExpense(cancel))
  rejected(r,cancel,'ALREADY_VOIDED')
})
async function compete(file, method, inputs, beforeRelease = () => {}) {
  const gate = new Int32Array(new SharedArrayBuffer(4))
  const workers = []
  try {
    const jobs = inputs.map((input, index) => {
      const username = index === 0 ? 'manager' : 'owner'
      const worker = new Worker(new URL('./expense-void-worker.mjs', import.meta.url), {
        workerData:{ file, username, password, gate, method, input }
      })
      workers.push(worker)
      let ready, fail, authorized = false
      const started = new Promise((resolve, reject) => { ready = resolve; fail = reject })
      const finished = new Promise((resolve, reject) => {
        let reply
        const stop = error => { fail(error); reject(error) }
        worker.on('message', msg => {
          if (msg === 'ready') {
            authorized = true
            ready()
          } else reply = msg
        })
        worker.on('error', stop)
        worker.on('exit', code => {
          if (code !== 0 || !reply) stop(Error('Worker stopped without a result, exit ' + code))
          else if (!authorized) stop(Error('Worker stopped before authorization'))
          else resolve(reply)
        })
      })
      return { started, finished }
    })
    const start = Promise.all(jobs.map(j => j.started)).then(() => {
      beforeRelease()
      Atomics.store(gate, 0, 1)
      Atomics.notify(gate, 0)
    })
    const [, results] = await Promise.all([start, Promise.all(jobs.map(j => j.finished))])
    return results.map(({ result, checks, employeeId }) => {
      assert.ok(checks.includes(false))
      if (result.code !== 'FORBIDDEN') assert.ok(checks.includes(true))
      return { result, employeeId }
    })
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()))
  }
}
test('concurrent admin and manager requests produce exactly one committed void',async t=>{
  const r=shop(t,'pro',false,true)
  r.db.exec('PRAGMA journal_mode=WAL')
  r.db.prepare('UPDATE users SET password_hash=?').run(await hashPassword(password))
  ok(r.record(draft))
  const inputs=[{id:1,reason:'manager correction'},{id:1,reason:'admin correction'}]
  const attempts=await compete(r.file,'voidExpense',inputs)
  assert.equal(attempts.filter(a=>a.result.ok).length,1)
  const index=attempts.findIndex(a=>a.result.ok)
  fail(attempts[1-index].result,'ALREADY_VOIDED')
  const stored=ok(r.get(1))
  assert.deepEqual(stored,ok(attempts[index].result))
  assert.equal(stored.voidInfo.by.id,attempts[index].employeeId)
  assert.equal(stored.voidInfo.reason,inputs[index].reason)
  assert.deepEqual(totals(r.db),[])
  assert.equal(rows(r.db).length,1)
})
