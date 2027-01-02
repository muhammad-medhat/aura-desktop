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
  return {db,perms,state,open,...createExpenseRepository(db,perms)}
}
const ok=x=>{assert.equal(x.ok,true,JSON.stringify(x));return x.data}
const fail=(x,code='INVALID_INPUT')=>assert.deepEqual(x,{ok:false,code})
const draft={categoryId:1,expenseDate:'2024-02-29',amountMinor:1250,method:'cash',
  description:'  إيجار المحل  ',reference:null}
const summary=(r,f)=>ok(r.summarize(f))
const empty={count:0,totalMinor:0,byDay:[],byMonth:[],byEmployee:[],byCategory:[],byMethod:[]}
function fixture(t){
  const r=shop(t)
  for(const [id,expenseDate,categoryId,method,amountMinor] of [
    [1,'2025-01-01',1,'cash',500],
    [1,'2024-02-29',1,'card',125],
    [2,'2024-02-29',2,'transfer',375],
    [2,'2024-03-01',2,'wallet',200],
    [2,'2024-12-31',1,'cash',300],
    [1,'2024-02-28',2,'cash',100],
  ]){
    r.state.user={id,role:id===1?'admin':'manager'}
    ok(r.record({...draft,expenseDate,categoryId,method,amountMinor,
      description:categoryId===1?'إيجار':'Power bill',reference:'INV-٠١'}))
  }
  return r
}
function reconcile(s){
  for(const group of [s.byDay,s.byMonth,s.byEmployee,s.byCategory,s.byMethod]){
    assert.equal(group.reduce((n,b)=>n+b.count,0),s.count)
    assert.equal(group.reduce((n,b)=>n+b.totalMinor,0),s.totalMinor)
  }
}
test('business dates group chronologically across leap day, months and years',t=>{
  const s=summary(fixture(t))
  assert.deepEqual([s.count,s.totalMinor],[6,1600])
  assert.deepEqual(s.byDay.map(x=>[x.date,x.count,x.totalMinor]),[
    ['2024-02-28',1,100],['2024-02-29',2,500],['2024-03-01',1,200],
    ['2024-12-31',1,300],['2025-01-01',1,500]])
  assert.deepEqual(s.byMonth.map(x=>[x.month,x.count,x.totalMinor]),[
    ['2024-02',3,600],['2024-03',1,200],['2024-12',1,300],['2025-01',1,500]])
  reconcile(s)
})
test('category, employee and all payment method counts and amounts reconcile',t=>{
  const s=summary(fixture(t))
  assert.deepEqual(s.byCategory.map(x=>[x.category.nameEn,x.count,x.totalMinor]),[['Rent',3,925],['Electricity',3,675]])
  assert.deepEqual(s.byEmployee.map(x=>[x.employee,x.count,x.totalMinor]),[
    [{id:1,displayName:'Owner'},3,725],[{id:2,displayName:'Manager'},3,875]])
  assert.deepEqual(s.byMethod.map(x=>[x.method,x.count,x.totalMinor]),[
    ['card',1,125],['cash',3,900],['transfer',1,375],['wallet',1,200]])
  reconcile(s)
})
test('empty database, absent date, and fully voided ledger produce empty summaries',t=>{
  const r=shop(t)
  assert.deepEqual(summary(r),empty)
  const e=ok(r.record(draft))
  assert.deepEqual(summary(r,{to:'2024-02-28'}),empty)
  ok(r.voidExpense({id:e.id,reason:'Duplicate'}))
  assert.deepEqual(summary(r),empty)
})
test('inclusive filters and partial months agree with history',t=>{
  const r=fixture(t)
  const f={from:'2024-02-29',to:'2024-03-01'}
  assert.deepEqual(summary(r,f).byMonth.map(x=>x.totalMinor),[500,200])
  for(const filter of [f,{from:'2024-12-31'},{to:'2024-02-29'},{method:'cash',categoryId:1},
    {...f,employeeId:2,categoryId:2,method:'wallet',search:'POWER'},
    {search:'إِيـجار'},{search:'inv-01'},{employeeId:1},{categoryId:99}]){
    const s=summary(r,filter),items=ok(r.history(filter)).items
    assert.equal(s.count,items.length)
    assert.equal(s.totalMinor,items.reduce((a,b)=>a+b.amountMinor,0))
    reconcile(s)
  }
})
test('void removes the original amount from every breakdown',t=>{
  const r=fixture(t)
  ok(r.voidExpense({id:3,reason:'Incorrect'}))
  const s=summary(r)
  assert.deepEqual([s.count,s.totalMinor],[5,1225])
  assert.equal(s.byMonth[0].totalMinor,225)
  assert.equal(s.byDay[1].totalMinor,125)
  assert.equal(s.byEmployee[1].totalMinor,500)
  assert.equal(s.byCategory[1].totalMinor,300)
  assert.deepEqual(summary(r,{method:'transfer'}),empty)
  reconcile(s)
})
test('archived labels and inactive recorders keep distinct IDs even with shared names',t=>{
  const r=fixture(t)
  ok(r.setCategoryActive({expected:ok(r.getCategory(2)),active:false}))
  r.db.exec("UPDATE users SET display_name='Owner',is_active=0 WHERE id=2")
  const s=summary(r)
  assert.equal(s.byCategory[1].category.active,false)
  assert.deepEqual(s.byEmployee.map(g=>g.employee.id),[1,2])
  assert.equal(s.totalMinor,1600)
})
test('the complete filtered period is independent of page limits',t=>{
  const r=shop(t)
  for(let n=0;n<103;n++)ok(r.record({...draft,amountMinor:1}))
  assert.equal(ok(r.history()).items.length,25)
  assert.equal(summary(r).totalMinor,103)
  assert.equal(summary(r).byDay[0].count,103)
})
test('invalid date, status overrides, extra arguments and getters are rejected',t=>{
  const r=shop(t)
  for(const f of [{to:'2023-02-29'},{from:'2024-02-29',to:'2024-02-28'}])fail(r.summarize(f),'INVALID_DATE')
  for(const f of [null,{limit:10},{cursor:{}},{employeeId:0},{categoryId:-1},{status:'all'},{search:''}])fail(r.summarize(f))
  fail(r.summarize({method:'credit'}),'INVALID_METHOD')
  fail(r.summarize({},1))
  let called=false
  fail(r.summarize({get from(){called=true;return '2025-01-01'}}))
  assert.equal(called,false)
})
test('safe boundary, aggregate overflow and recovery by void',t=>{
  const r=shop(t)
  ok(r.record({...draft,amountMinor:Number.MAX_SAFE_INTEGER}))
  assert.equal(summary(r).totalMinor,Number.MAX_SAFE_INTEGER)
  ok(r.record({...draft,amountMinor:1}))
  fail(r.summarize(),'AMOUNT_OVERFLOW')
  assert.equal(r.db.isTransaction,false)
  ok(r.voidExpense({id:2,reason:'Duplicate'}))
  assert.equal(summary(r).totalMinor,Number.MAX_SAFE_INTEGER)
})
test('wrong daily allocations are rejected even if grand total stays the same',t=>{
  const r=fixture(t)
  r.db.exec(`DROP VIEW expense_daily_totals;
    CREATE VIEW expense_daily_totals AS SELECT expense_date,category_id,method,
    sum(amount_minor)+CASE method WHEN 'transfer' THEN 1 WHEN 'card' THEN -1 ELSE 0 END AS total_minor
    FROM expenses WHERE voided_at IS NULL GROUP BY expense_date,category_id,method`)
  fail(r.summarize(),'FAILED')
  assert.equal(r.db.isTransaction,false)
})
test('missing category link cannot silently reduce totals',t=>{
  const r=fixture(t)
  r.db.exec('PRAGMA foreign_keys=OFF; DELETE FROM expense_categories WHERE id=1')
  fail(r.summarize(),'FAILED')
})
test('financial results are withheld from unauthorized or changed sessions',t=>{
  for(const r of [shop(t,'standard'),shop(t,'pro',true)])fail(r.summarize(),'FORBIDDEN')
  const r=fixture(t)
  let entered=false
  const api=createExpenseRepository(r.db,{requirePermission(k){
    if(r.db.isTransaction)entered=true
    else if(entered)r.state.user={...r.state.user}
    return r.perms.requirePermission(k)
  }})
  fail(api.summarize(),'FORBIDDEN')
  r.state.user={id:3,role:'cashier'}
  fail(r.summarize(),'FORBIDDEN')
  r.state.status='locked'
  fail(r.summarize(),'FORBIDDEN')
})
test('read-only summary respects caller transactions',t=>{
  const r=fixture(t)
  const count=()=>r.db.prepare('SELECT total_changes() n').get().n
  const before=count()
  summary(r)
  assert.equal(count(),before)
  r.db.exec('BEGIN')
  fail(r.summarize(),'BUSY')
  assert.ok(r.db.isTransaction)
  r.db.exec('ROLLBACK')
})
