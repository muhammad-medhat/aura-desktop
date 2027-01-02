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
const ids=(r,filter)=>ok(r.history(filter)).items.map(x=>x.id)
function fixture(t){
  const r=shop(t)
  ok(r.record({...draft,reference:'INV-٠١_%'}))
  r.state.user={id:2,role:'manager'}
  ok(r.record({...draft,categoryId:2,description:'Meter bill',method:'transfer',expenseDate:'2024-03-01'}))
  ok(r.record({...draft,method:'wallet',description:'توصيل'}))
  r.state.user={id:1,role:'admin'}
  ok(r.record({...draft,method:'card',expenseDate:'2024-02-28'}))
  r.db.exec("UPDATE expenses SET voided_at=CURRENT_TIMESTAMP,voided_by=2,void_reason='Wrong receipt' WHERE id=4")
  return r
}
test('empty history, missing ID and exact detail including author and category',t=>{
  const r=shop(t)
  assert.deepEqual(ok(r.history()),{items:[],more:false,nextCursor:null})
  fail(r.get(1),'NOT_FOUND')
  const saved=ok(r.record(draft))
  assert.deepEqual(ok(r.get(saved.id)),saved)
  assert.deepEqual(ok(r.history()).items,[saved])
})
test('posted, active, voided and all preserve original author and voiding employee',t=>{
  const r=fixture(t)
  assert.deepEqual(ids(r),[2,3,1])
  assert.deepEqual(ids(r,{status:'active'}),[2,3,1])
  assert.deepEqual(ids(r,{status:'all'}),[2,3,1,4])
  assert.deepEqual(ids(r,{status:'voided',employeeId:1}),[4])
  assert.deepEqual(ids(r,{status:'voided',employeeId:2}),[])
  const e=ok(r.get(4))
  assert.deepEqual(e.voidInfo.by,{id:2,displayName:'Manager'})
  assert.equal(e.voidInfo.reason,'Wrong receipt')
  assert.equal(e.recordedBy.id,1)
  assert.equal(e.method,'card')
})
test('Arabic, English and literal wildcard matches cover labels, references and reasons',t=>{
  const r=fixture(t)
  for(const [search,expected] of [['إِيـجَار',[3,1]],['bILL',[2]],['electricity',[2]],['الكهرباء',[2]],
    ['INV-01',[1]],['۰۱',[1]],['_%',[1]],['Manager',[2,3]],["' OR 1=1 --",[]]])
    assert.deepEqual(ids(r,{search}),expected)
  assert.deepEqual(ids(r,{search:'wrong',status:'all'}),[4])
})
test('inclusive dates and combined filters use shop dates',t=>{
  const r=fixture(t)
  assert.deepEqual(ids(r,{from:'2024-02-29',to:'2024-02-29'}),[3,1])
  assert.deepEqual(ids(r,{from:'2024-03-01'}),[2])
  assert.deepEqual(ids(r,{to:'2024-02-28',status:'all'}),[4])
  assert.deepEqual(ids(r,{employeeId:2,categoryId:1,method:'wallet',search:'توصيل',from:'2024-02-29'}),[3])
  for(const [method,id] of [['cash',1],['transfer',2],['wallet',3],['card',4]])
    assert.deepEqual(ids(r,{method,status:'all'}),[id])
})
for(const order of ['asc','desc'])test(order+' pages handle ties and exclude new backdated rows',t=>{
  const r=fixture(t)
  const filter={status:'all',limit:1,order}
  const seen=[]
  let cursor
  for(let i=0;i<4;i++){
    const page=ok(r.history({...filter,cursor}))
    seen.push(page.items[0].id)
    assert.equal(page.more,i<3)
    cursor=page.nextCursor
    if(!i)ok(r.record({...draft,expenseDate:'2024-02-29'}))
  }
  assert.equal(cursor,null)
  assert.deepEqual(seen,order==='asc'?[4,1,3,2]:[2,3,1,4])
  assert.equal(ids(r,{status:'all'}).length,5)
})
test('scope rejects changed filters and malformed cursor data',t=>{
  const r=fixture(t),cursor=ok(r.history({limit:1})).nextCursor
  for(const change of [{search:'rent'},{employeeId:1},{categoryId:1},{method:'card'},{status:'all'},
    {order:'asc'},{from:'2024-01-01'},{to:'2025-01-01'}])fail(r.history({...change,cursor}))
  for(const patch of [{date:'2023-02-29'},{maxId:0},{id:-1},{scope:'bad'},{extra:true}])
    fail(r.history({cursor:{...cursor,...patch}}))
})
test('strict filter and argument validation never calls accessors',t=>{
  const r=fixture(t)
  for(const id of [null,0,-1,1.5,'1'])fail(r.get(id))
  for(const f of [{limit:0},{limit:101},{order:'invalid'},{status:'unknown'},{search:' '},
    {categoryId:-1},{employeeId:'2'},{cursor:null},{other:true}])fail(r.history(f))
  fail(r.history({method:'credit'}),'INVALID_METHOD')
  fail(r.history({from:'2025-02-29'}),'INVALID_DATE')
  fail(r.history({from:'2025-01-01',to:'2024-01-01'}),'INVALID_DATE')
  let called=false
  fail(r.history({get search(){called=true;return 'x'}}))
  assert.equal(called,false)
  fail(r.history({},1))
})
test('archived categories and inactive employees stay readable with limited employee data',t=>{
  const r=fixture(t)
  ok(r.setCategoryActive({expected:ok(r.getCategory(1)),active:false}))
  r.db.exec('UPDATE users SET is_active=0 WHERE id=2')
  const e=ok(r.get(3))
  assert.equal(e.category.active,false)
  assert.deepEqual(e.recordedBy,{id:2,displayName:'Manager'})
  assert.deepEqual(ids(r,{categoryId:1}),[3,1])
  assert.deepEqual(ok(r.get(4)).voidInfo.by,e.recordedBy)
})
test('Standard, locked and cashier sessions cannot read details or history',t=>{
  const r=fixture(t),standard=shop(t,'standard')
  const deny=api=>{fail(api.get(1),'FORBIDDEN');fail(api.history(),'FORBIDDEN')}
  deny(standard)
  r.state.status='locked';deny(r)
  r.state.status='authenticated';r.state.user={id:3,role:'cashier'};deny(r)
})
test('corrupt links fail closed instead of silently dropping an expense',t=>{
  const r=fixture(t)
  r.db.exec('PRAGMA foreign_keys=OFF; DELETE FROM expense_categories WHERE id=1')
  fail(r.get(1),'FAILED')
  fail(r.history(),'FAILED')
  assert.equal(r.db.isTransaction,false)
})
test('caller transaction remains open and read-only results do not modify data',t=>{
  const r=fixture(t)
  r.db.exec('BEGIN')
  fail(r.history(),'BUSY');fail(r.get(1),'BUSY')
  assert.ok(r.db.isTransaction)
  r.db.exec('ROLLBACK')
  const changes=()=>r.db.prepare('SELECT total_changes() n').get().n
  const before=changes()
  ok(r.history({search:'rent'}));ok(r.get(1))
  assert.equal(changes(),before)
})
