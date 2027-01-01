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
const rows=db=>db.prepare('SELECT * FROM expenses ORDER BY id').all()
function rejected(r,input,code){
  const before=rows(r.db)
  fail(r.record(input),code)
  assert.deepEqual(rows(r.db),before)
  assert.equal(r.db.isTransaction,false)
}
test('cash uses shop date, UTC creation time and authenticated author only',t=>{
  const r=shop(t)
  const e=ok(r.record(draft))
  assert.equal(e.category.nameEn,'Rent')
  assert.deepEqual(e.recordedBy,{id:1,displayName:'Owner'})
  assert.equal(e.voidInfo,null)
  assert.match(e.createdAt,/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/)
  assert.deepEqual({...rows(r.db)[0]},{id:e.id,category_id:1,user_id:1,expense_date:'2024-02-29',
    amount_minor:1250,method:'cash',description:'إيجار المحل',reference:null,created_at:e.createdAt,
    voided_at:null,void_reason:null,voided_by:null})
  for(const table of ['purchases','supplier_payments','sales','stock_movements'])
    assert.equal(r.db.prepare('SELECT count(*) n FROM '+table).get().n,0)
})
test('manager receipts preserve references and daily totals for each payment method',t=>{
  const r=shop(t)
  r.state.user={id:2,role:'manager'}
  for(const method of ['cash','card','transfer','wallet']){
    const e=ok(r.record({...draft,method,reference:"  INV-'٠١  "}))
    assert.equal(e.method,method)
    assert.equal(e.reference,"INV-'٠١")
    assert.equal(e.recordedBy.id,2)
  }
  const daily=r.db.prepare('SELECT * FROM expense_daily_totals').all()
  assert.equal(daily.length,4)
  assert.equal(daily.reduce((n,x)=>n+x.total_minor,0),5000)
})
test('only positive safe integer minor units are accepted',t=>{
  const r=shop(t)
  for(const amountMinor of [0,-1,1.01,NaN,Infinity,'120',true,null,1n,2**53])
    rejected(r,{...draft,amountMinor},'INVALID_AMOUNT')
  for(const amountMinor of [1,Number.MAX_SAFE_INTEGER])
    assert.equal(ok(r.record({...draft,amountMinor})).amountMinor,amountMinor)
})
test('strict business calendar dates including century leap rules',t=>{
  const r=shop(t)
  for(const expenseDate of ['0000-01-01','1900-02-29','2025-02-29','2024-04-31','2026-13-01',
    '2024-1-02','2024-02-29T00:00:00Z',' 2024-02-29',null,123])
    rejected(r,{...draft,expenseDate},'INVALID_DATE')
  assert.equal(ok(r.record({...draft,expenseDate:'2000-02-29'})).expenseDate,'2000-02-29')
})
test('unsupported methods and malformed text cannot enter the ledger',t=>{
  const r=shop(t)
  for(const method of ['credit','bank','Cash','split',null,1])
    rejected(r,{...draft,method},'INVALID_METHOD')
  for(const description of ['',null,' ','ـ','\u200b','\n','x\0y','x'.repeat(501)])
    rejected(r,{...draft,description})
  for(const reference of [1,'','   ','\u202e','x'.repeat(101)])
    rejected(r,{...draft,reference})
  ok(r.record({...draft,description:'س'.repeat(500),reference:'A'.repeat(100)}))
})
test('forged identity, extra arguments and getters are rejected without evaluation',t=>{
  const r=shop(t)
  for(const extra of [{employeeId:2},{userId:2},{createdAt:'today'},{voidedBy:2},{id:1},{role:'admin'}])
    rejected(r,{...draft,...extra})
  let invoked=false
  rejected(r,{...draft,get amountMinor(){invoked=true;return 999}})
  rejected(r,new Proxy(draft,{get(){invoked=true}}))
  fail(r.record(draft,2))
  assert.equal(invoked,false)
  assert.deepEqual(rows(r.db),[])
})
test('category validation observes a second connection archiving and restoring the selection',t=>{
  const r=shop(t,'pro',false,true),other=createExpenseRepository(r.open(),r.perms)
  rejected(r,{...draft,categoryId:0})
  rejected(r,{...draft,categoryId:999},'NOT_FOUND')
  const selected=ok(r.getCategory(1))
  const archived=ok(other.setCategoryActive({expected:selected,active:false}))
  rejected(r,draft,'INACTIVE')
  ok(other.setCategoryActive({expected:archived,active:true}))
  ok(r.record(draft))
})
test('Standard, packaged preview, cashier, locked and inactive employees cannot record',t=>{
  for(const r of [shop(t,'standard'),shop(t,'pro',true)])rejected(r,draft,'FORBIDDEN')
  const r=shop(t)
  r.state.user={id:3,role:'cashier'}
  rejected(r,draft,'FORBIDDEN')
  r.state.user={id:1,role:'admin'}
  r.state.status='locked'
  rejected(r,draft,'FORBIDDEN')
  r.state.status='authenticated'
  r.db.exec('UPDATE users SET is_active=0 WHERE id=1')
  rejected(r,draft,'FORBIDDEN')
})
test('outer transactions and competing SQLite writers remain protected',t=>{
  const r=shop(t,'pro',false,true),db=r.open(),other=createExpenseRepository(db,r.perms)
  r.db.exec('BEGIN IMMEDIATE')
  fail(r.record(draft),'BUSY')
  fail(other.record(draft),'BUSY')
  assert.ok(r.db.isTransaction)
  r.db.exec('ROLLBACK')
  ok(other.record(draft))
  assert.equal(rows(r.db).length,1)
})
test('session replacement after insert rolls back the entire operation',t=>{
  const r=shop(t)
  r.db.function('relogin',()=>{r.state.user={...r.state.user};return 1})
  r.db.exec('CREATE TEMP TRIGGER changed AFTER INSERT ON expenses BEGIN SELECT relogin(); END')
  rejected(r,draft,'FORBIDDEN')
})
test('unexpected void after insert fails readback and rolls back',t=>{
  const r=shop(t)
  r.db.exec(`CREATE TEMP TRIGGER changed AFTER INSERT ON expenses BEGIN
    UPDATE expenses SET voided_at=CURRENT_TIMESTAMP,voided_by=1,void_reason='fault' WHERE id=NEW.id; END`)
  rejected(r,draft,'FAILED')
})
test('deferred commit failure is invisible on a second connection and retry succeeds',t=>{
  const r=shop(t,'pro',false,true),reader=r.open()
  r.db.exec(`CREATE TABLE broken(id INTEGER REFERENCES expenses(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TEMP TRIGGER late AFTER INSERT ON expenses BEGIN INSERT INTO broken VALUES(-1); END`)
  rejected(r,draft,'FAILED')
  assert.deepEqual(rows(reader),[])
  r.db.exec('DROP TRIGGER late')
  ok(r.record(draft))
  assert.equal(rows(reader).length,1)
  assert.deepEqual(reader.prepare('PRAGMA foreign_key_check').all(),[])
})
