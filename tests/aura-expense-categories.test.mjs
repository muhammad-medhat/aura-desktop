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
const labels=(nameEn,nameAr=null)=>({nameEn,nameAr})
const ok=x=>{assert.equal(x.ok,true,JSON.stringify(x));return x.data}
const fail=(x,code='INVALID_INPUT')=>assert.deepEqual(x,{ok:false,code})
const list=(r,filter)=>ok(r.listCategories(filter))
const rename=(r,expected,n)=>r.renameCategory({expected,names:labels(n)})
const status=(r,expected,active)=>r.setCategoryActive({expected,active})
test('seeded list, Arabic-only, English-only and normalized bilingual creation',t=>{
  const r=shop(t)
  assert.equal(list(r).length,10)
  r.state.user={id:2,role:'manager'}
  for(const names of [labels(null,'وقود'),labels('Insurance'),labels('  Shop   fee ',' رسوم  المحل ')]){
    const row=ok(r.createCategory(names))
    assert.ok(row.active)
    assert.deepEqual(ok(r.getCategory(row.id)),row)
  }
  assert.equal(list(r,{search:'SHOP fee'})[0].nameAr,'رسوم المحل')
  fail(r.getCategory(999),'NOT_FOUND')
})
test('literal Arabic and English substrings including SQL wildcard characters',t=>{
  const r=shop(t)
  const row=ok(r.createCategory(labels('Bank_% fee','رسوم بنكية')))
  for(const search of ['بَنْـك','BANK_','%','_'])assert.deepEqual(list(r,{search}),[row])
  assert.deepEqual(list(r,{search:"' OR 1=1 --"}),[])
})
test('both labels remain reserved while inactive and conflicts do not partially rename',t=>{
  const r=shop(t)
  const a=ok(r.createCategory(labels('Office Fee','رسوم المكتب')))
  const b=ok(r.createCategory(labels('Commission')))
  const inactive=ok(status(r,a,false))
  for(const names of [labels('OFFICE   fee'),labels('Another','رُسـوم المكتب')]){
    fail(r.createCategory(names),'DUPLICATE_CATEGORY')
    fail(r.renameCategory({expected:b,names}),'DUPLICATE_CATEGORY')
  }
  assert.deepEqual(ok(r.getCategory(b.id)),b)
  assert.deepEqual(list(r,{status:'inactive'}),[inactive])
  assert.equal(list(r).length,11)
  assert.equal(list(r,{status:'all'}).length,12)
  assert.deepEqual(ok(status(r,inactive,false)),inactive)
  assert.ok(ok(status(r,inactive,true)).active)
})
test('malformed input and accessor injection never reach a write',t=>{
  const r=shop(t)
  let called=false
  for(const input of [null,{},labels(null),labels('  '),labels('x'.repeat(101)),labels('\u200b'),labels('ـ'),
    labels('x\ny'),{...labels('New'),active:true},{nameAr:null,get nameEn(){called=true;return 'Bad'}}])
    fail(r.createCategory(input))
  fail(r.listCategories({status:'wrong'}))
  fail(r.listCategories({search:''}))
  fail(r.getCategory(1,2))
  fail(status(r,list(r)[0],1))
  assert.equal(called,false)
  assert.equal(list(r).length,10)
})
test('two writers recheck reserved names and stale edits after lock release',t=>{
  const r=shop(t,'pro',false,true)
  const second=createExpenseRepository(r.open(),r.perms)
  const original=ok(second.getCategory(1))
  r.db.exec('BEGIN IMMEDIATE')
  fail(rename(second,original,'Another'),'BUSY')
  fail(r.getCategory(1),'BUSY')
  assert.ok(r.db.isTransaction)
  r.db.exec('ROLLBACK')
  const edited=ok(rename(r,original,'Lease'))
  fail(rename(second,original,'Other'),'STALE_RECORD')
  fail(status(second,original,false),'STALE_RECORD')
  fail(second.createCategory(labels('LEASE')),'DUPLICATE_CATEGORY')
  ok(status(second,edited,false))
  fail(rename(r,edited,'New'),'STALE_RECORD')
  assert.equal(ok(r.getCategory(1)).active,false)
})
test('posted and voided expenses survive rename, archive and reactivation',t=>{
  const r=shop(t)
  const add=r.db.prepare(`INSERT INTO expenses(category_id,user_id,expense_date,amount_minor,method,description)
    VALUES(1,1,'2026-12-31',1250,'cash','Office')`)
  add.run();add.run()
  r.db.exec("UPDATE expenses SET voided_by=2,void_reason='Duplicate',voided_at=CURRENT_TIMESTAMP WHERE id=2")
  const history=()=>r.db.prepare('SELECT * FROM expenses ORDER BY id').all()
  const before=history()
  const edited=ok(rename(r,ok(r.getCategory(1)),'Shop lease'))
  const archived=ok(status(r,edited,false))
  assert.throws(()=>add.run(),/Inactive/)
  assert.equal(r.db.prepare('SELECT total_minor FROM expense_daily_totals').get().total_minor,1250)
  ok(status(r,archived,true))
  assert.deepEqual(history(),before)
  add.run()
  assert.deepEqual(r.db.prepare('PRAGMA foreign_key_check').all(),[])
})
test('Standard, packaged preview, locked, cashier and deactivated employee denied',t=>{
  const r=shop(t),expected=ok(r.getCategory(1))
  function denied(api){
    for(const result of [api.listCategories(),api.getCategory(1),api.createCategory(labels('New')),
      rename(api,expected,'Lease'),status(api,expected,false)])fail(result,'FORBIDDEN')
  }
  denied(shop(t,'standard'));denied(shop(t,'pro',true))
  r.state.status='locked';denied(r)
  r.state.status='authenticated';r.state.user={id:3,role:'cashier'};denied(r)
  r.state.user={id:1,role:'admin'}
  r.db.exec('UPDATE users SET is_active=0 WHERE id=1')
  denied(r)
})
test('same user signing in again during an update rolls back the change',t=>{
  const r=shop(t),before=ok(r.getCategory(1))
  r.db.function('relogin',()=>{r.state.user={...r.state.user};return 1})
  r.db.exec('CREATE TEMP TRIGGER changed AFTER UPDATE ON expense_categories BEGIN SELECT relogin(); END')
  fail(rename(r,before,'Lease'),'FORBIDDEN')
  assert.deepEqual(ok(r.getCategory(1)),before)
})
test('late SQLite failure is sanitized and a retry creates exactly one row',t=>{
  const r=shop(t)
  r.db.exec("CREATE TEMP TRIGGER fault AFTER INSERT ON expense_categories BEGIN SELECT RAISE(FAIL,'private'); END")
  fail(r.createCategory(labels('Insurance')),'FAILED')
  assert.equal(r.db.isTransaction,false)
  r.db.exec('DROP TRIGGER fault')
  ok(r.createCategory(labels('Insurance')))
  assert.equal(list(r).length,11)
})
