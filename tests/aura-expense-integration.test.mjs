import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { Worker } from 'node:worker_threads'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runMigrations, CURRENT_SCHEMA_VERSION } from '../src/main/database/migrate.ts'
import { createPolicy } from '../src/main/editionPolicy.ts'
import { createAuthService } from '../src/main/services/authService.ts'
import { hashPassword } from '../src/main/services/passwordService.ts'
import { createPermissionService } from '../src/main/services/permissionService.ts'
import { createExpenseService } from "../src/main/services/expenseService.ts"
const password = randomUUID()
const hash = await hashPassword(password)
function ok(reply) {
  assert.equal(reply.ok, true, JSON.stringify(reply))
  return reply.data
}
function fails(reply, code) {
  assert.deepEqual(reply, { ok:false, code })
}
function integrity(db) {
  assert.equal(db.isTransaction, false)
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, CURRENT_SCHEMA_VERSION)
  assert.equal(db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  assert.deepEqual(db.prepare('PRAGMA integrity_check').all().map(r => r.integrity_check), ['ok'])
}

async function shop(t) {
  const root = mkdtempSync(join(tmpdir(), 'aura-expenses-'))
  const file = join(root, 'shop.db')
  const connections = []
  const sessions = []
  t.after(() => {
    for (const auth of sessions) auth.dispose()
    for (const db of connections) if (db.isOpen) db.close()
    rmSync(root, { recursive:true, force:true, maxRetries:8, retryDelay:100 })
  })
  function open(path = file) {
    const db = new DatabaseSync(path)
    connections.push(db)
    db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000')
    assert.equal(db.prepare('PRAGMA journal_mode=WAL').get().journal_mode, 'wal')
    return db
  }
  const db = open()
  runMigrations(db)
  db.prepare(`INSERT INTO users(role_id,username,display_name,password_hash)
    SELECT id,code,code,? FROM roles WHERE code IN ('admin','manager','cashier')`).run(hash)
  const auth = createAuthService(db)
  sessions.push(auth)
  const state = await auth.login({ username:'admin', password })
  assert.equal(state.ok, true)
  const policy = createPolicy(false,'pro')
  assert.equal(policy.info.edition,'pro')
  const perms=createPermissionService(auth,policy)
  const api=createExpenseService(db,perms)
  return {policy,file,open,db,auth,perms,api,userId:state.state.user.id}
}

// All workers must authorize against the same committed state before release.
// Do not depend on scheduler timing, sleeps or a particular winner.
async function compete(file, method, inputs, beforeRelease = () => {}) {
  const gate = new Int32Array(new SharedArrayBuffer(4))
  const workers = []
  try {
    const jobs = inputs.map((input, index) => {
      const username = index === 0 ? 'manager' : 'admin'
      const worker = new Worker(new URL('./expense-worker.mjs', import.meta.url), {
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

const draft = {categoryId:1,expenseDate:'2024-02-29',amount:'١٢٫٥٠',
  method:'cash',description:'إيجار المحل',reference:null}
const names = {nameAr:null,nameEn:'Fuel'}
function winner(results, error) {
  assert.equal(results.filter(x=>x.result.ok).length,1,JSON.stringify(results))
  const i=results.findIndex(x=>x.result.ok)
  fails(results[1-i].result,error)
  return i
}
function snapshot(db) {
  return ['expenses','expense_categories','expense_daily_totals'].map(table=>
    db.prepare('SELECT * FROM '+table+' ORDER BY 1,2,3').all())
}
function reconcile(r,count,total) {
  const s=ok(r.api.summarize())
  assert.deepEqual([s.count,s.totalMinor],[count,total])
  for(const group of [s.byDay,s.byMonth,s.byEmployee,s.byCategory,s.byMethod]){
    assert.equal(group.reduce((sum,x)=>sum+x.totalMinor,0),total)
    assert.equal(group.reduce((sum,x)=>sum+x.count,0),count)
  }
  assert.equal(r.db.prepare('SELECT COALESCE(SUM(total_minor),0) n FROM expense_daily_totals').get().n,total)
  integrity(r.db)
  return s
}

test('two employees record against the same daily total without losing a payment',async t=>{
  const r=await shop(t)
  const results=await compete(r.file,'record',[draft,{...draft,amount:'0.01'}])
  const rows=results.map(({result,employeeId})=>{
    const row=ok(result)
    assert.equal(row.recordedBy.id,employeeId)
    assert.deepEqual(ok(r.api.get(row.id)),row)
    return row
  })
  assert.notEqual(rows[0].id,rows[1].id)
  assert.deepEqual(rows.map(x=>x.amountMinor),[1250,1])
  const s=reconcile(r,2,1251)
  assert.equal(s.byEmployee.length,2)
  for(const row of rows) assert.equal(ok(r.api.summarize({employeeId:row.recordedBy.id})).totalMinor,row.amountMinor)
})

test('competing voids correct the balance once and retain the winning audit fields',async t=>{
  const r=await shop(t)
  const original=ok(r.api.record(draft))
  ok(r.api.record({...draft,amount:'3.10'}))
  const inputs=['Duplicate receipt','Wrong amount'].map(reason=>({id:original.id,reason}))
  const results=await compete(r.file,'voidExpense',inputs)
  const i=winner(results,'ALREADY_VOIDED')
  const saved=ok(r.api.get(original.id))
  assert.deepEqual({...saved,voidInfo:null},original)
  assert.equal(saved.voidInfo.by.id,results[i].employeeId)
  assert.equal(saved.voidInfo.reason,inputs[i].reason)
  fails(r.api.voidExpense(inputs[1-i]),'ALREADY_VOIDED')
  assert.deepEqual(ok(r.api.get(original.id)),saved)
  reconcile(r,1,310)
})

test('normalized category names stay unique through concurrent creation and archival',async t=>{
  const r=await shop(t)
  const results=await compete(r.file,'createCategory',[names,{...names,nameEn:' FUEL '}])
  const expected=ok(results[winner(results,'DUPLICATE_CATEGORY')].result)
  ok(r.api.setCategoryActive({expected,active:false}))
  fails(r.api.createCategory(names),'DUPLICATE_CATEGORY')
  assert.equal(ok(r.api.listCategories({status:'all',search:'fuel'})).length,1)
  integrity(r.db)
})

test('stale category edits cannot overwrite the winner or relink existing expenses',async t=>{
  const r=await shop(t)
  const expected=ok(r.api.createCategory(names))
  const row=ok(r.api.record({...draft,categoryId:expected.id}))
  const before=snapshot(r.db)[0]
  const results=await compete(r.file,'renameCategory',['Petrol','Diesel'].map(nameEn=>({expected,names:{...names,nameEn}})))
  const saved=ok(results[winner(results,'STALE_RECORD')].result)
  assert.deepEqual(ok(r.api.getCategory(expected.id)),saved)
  assert.deepEqual(snapshot(r.db)[0],before)
  assert.equal(ok(r.api.get(row.id)).categoryId,expected.id)
  reconcile(r,1,1250)
})

test('category deactivated after authorization blocks posting until reactivation',async t=>{
  const r=await shop(t)
  const expected=ok(r.api.createCategory(names))
  const input={...draft,categoryId:expected.id}
  const [attempt]=await compete(r.file,'record',[input],()=>ok(r.api.setCategoryActive({expected,active:false})))
  fails(attempt.result,'INACTIVE')
  reconcile(r,0,0)
  ok(r.api.setCategoryActive({expected:ok(r.api.getCategory(expected.id)),active:true}))
  ok(r.api.record(input))
  reconcile(r,1,1250)
})

test('disabling the manager between authorization and write prevents recording',async t=>{
  const r=await shop(t)
  const before=snapshot(r.db)
  const [attempt]=await compete(r.file,'record',[draft],()=>r.db.exec("UPDATE users SET is_active=0 WHERE username='manager'"))
  fails(attempt.result,'FORBIDDEN')
  assert.deepEqual(snapshot(r.db),before)
  integrity(r.db)
})

test('deferred commit failure rolls back the record and releases the writer',async t=>{
  const r=await shop(t)
  const reader=r.open()
  const before=snapshot(reader)
  r.db.exec('CREATE TABLE broken(id INTEGER REFERENCES expenses(id) DEFERRABLE INITIALLY DEFERRED); CREATE TEMP TRIGGER late AFTER INSERT ON expenses BEGIN INSERT INTO broken VALUES(-1); END')
  fails(r.api.record(draft),'FAILED')
  assert.deepEqual(snapshot(reader),before)
  integrity(r.db)
  r.db.exec('DROP TRIGGER late')
  ok(r.api.record(draft))
  assert.equal(snapshot(reader)[0].length,1)
  reconcile(r,1,1250)
})

test('loss of void permission after SQL update restores the ledger and audit state',async t=>{
  const r=await shop(t)
  const {id}=ok(r.api.record(draft))
  const reader=r.open()
  const before=snapshot(reader)
  let revoked=false
  const restricted=createExpenseService(r.db,{requirePermission(key){
    if(revoked && key==='expenses.void') throw Error('private')
    return r.perms.requirePermission(key)
  }})
  r.db.function('revoke_void',()=>{revoked=true;return 1})
  r.db.exec('CREATE TEMP TRIGGER fault AFTER UPDATE ON expenses BEGIN SELECT revoke_void(); END')
  fails(restricted.voidExpense({id,reason:'Duplicate'}),'FORBIDDEN')
  assert.equal(revoked,true)
  assert.deepEqual(snapshot(reader),before)
  reconcile(r,1,1250)
})

test('all ten operations reject Standard, packaged preview overrides, cashier and locked sessions',async t=>{
  const r=await shop(t)
  const {id}=ok(r.api.record(draft))
  const expected=ok(r.api.getCategory(1))
  const before=snapshot(r.db)
  function deny(api) {
    const calls={listCategories:[],getCategory:[1],createCategory:[names],
      renameCategory:[{expected,names}],setCategoryActive:[{expected,active:false}],
      record:[draft],history:[],get:[id],summarize:[],voidExpense:[{id,reason:'Duplicate'}]}
    for(const [method,args] of Object.entries(calls)) fails(api[method](...args),'FORBIDDEN')
    assert.deepEqual(snapshot(r.db),before)
  }
  fails(r.api.record({...draft,recordedBy:999}),'INVALID_INPUT')
  fails(r.api.voidExpense({id,reason:'Duplicate',userId:999}),'INVALID_INPUT')
  for(const policy of [createPolicy(false,'standard'),createPolicy(true,'pro')]){
    deny(createExpenseService(r.db,createPermissionService(r.auth,policy)))
  }
  const db=r.open()
  const auth=createAuthService(db)
  try {
    const cashier=createExpenseService(db,createPermissionService(auth,r.policy))
    deny(cashier)
    assert.ok((await auth.login({username:'cashier',password})).ok)
    deny(cashier)
  } finally { auth.dispose() }
  r.auth.systemLock()
  deny(r.api)
  integrity(r.db)
})

test('reopened ledger retains archived and voided history and reconciles across year end',async t=>{
  const r=await shop(t)
  const category=ok(r.api.createCategory(names))
  const receipt=ok(r.api.record({...draft,expenseDate:'2023-12-31',method:'transfer',reference:'TR-1'}))
  const card=ok(r.api.record({...draft,categoryId:category.id,amount:'3.01',method:'card'}))
  ok(r.api.record({...draft,amount:'0.99',method:'wallet'}))
  const cancelled=ok(r.api.voidExpense({id:ok(r.api.record(draft)).id,reason:'Duplicate'}))
  ok(r.api.setCategoryActive({expected:category,active:false}))
  reconcile(r,3,1650)
  r.auth.systemLock()
  r.db.close()
  const db=r.open()
  const auth=createAuthService(db)
  try {
    assert.ok((await auth.login({username:'manager',password})).ok)
    const api=createExpenseService(db,createPermissionService(auth,r.policy))
    const s=reconcile({api,db},3,1650)
    assert.deepEqual(Object.fromEntries(s.byMonth.map(x=>[x.month,x.totalMinor])),{'2023-12':1250,'2024-02':400})
    assert.deepEqual(Object.fromEntries(s.byMethod.map(x=>[x.method,x.totalMinor])),{transfer:1250,card:301,wallet:99})
    assert.equal(ok(api.summarize({categoryId:category.id})).totalMinor,card.amountMinor)
    assert.equal(ok(api.summarize({from:draft.expenseDate,to:draft.expenseDate})).totalMinor,400)
    assert.deepEqual(ok(api.get(receipt.id)),receipt)
    assert.deepEqual(ok(api.history({status:'voided'})).items,[cancelled])
    assert.equal(ok(api.history({status:'posted'})).items.length,3)
  } finally { auth.dispose() }
})
