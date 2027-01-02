import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {runMigrations} from '../src/main/database/migrate.ts'
import {createPolicy} from '../src/main/editionPolicy.ts'
import {createPermissionService} from '../src/main/services/permissionService.ts'
import {randomUUID} from 'node:crypto'
import {createAuthService} from '../src/main/services/authService.ts'
import {hashPassword} from '../src/main/services/passwordService.ts'
import {createExpenseService} from '../src/main/services/expenseService.ts'

function shop(t,edition='pro',packaged=false){
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  db.exec('PRAGMA foreign_keys=ON')
  runMigrations(db)
  db.exec(`INSERT INTO users(id,role_id,username,display_name,password_hash)
    SELECT 1,id,'owner','Owner','test' FROM roles WHERE code='admin';
    INSERT INTO users(id,role_id,username,display_name,password_hash)
    SELECT 2,id,'manager','Manager','test' FROM roles WHERE code='manager';
    INSERT INTO users(id,role_id,username,display_name,password_hash)
    SELECT 3,id,'cashier','Cashier','test' FROM roles WHERE code='cashier'`)
  const state={status:'authenticated',user:{id:1,role:'admin'}}
  const perms=createPermissionService({getStateForAuthorization:()=>state},createPolicy(packaged,edition))
  return {db,perms,state,api:createExpenseService(db,perms)}
}
const ok=x=>{assert.equal(x.ok,true,JSON.stringify(x));return x.data}
const fail=(x,code='INVALID_INPUT')=>assert.deepEqual(x,{ok:false,code})
const draft={categoryId:1,expenseDate:'2024-02-29',amountMinor:1250,method:'cash',
  description:'  إيجار المحل  ',reference:null}
const rows=db=>db.prepare('SELECT * FROM expenses ORDER BY id').all()
const names={nameAr:'وقود',nameEn:'Fuel'}
const cancel={id:1,reason:'Duplicate'}
const decimal=amount=>({categoryId:1,expenseDate:draft.expenseDate,method:'card',description:'إيجار',reference:null,amount})
function deny(api){
  const calls={listCategories:[],getCategory:[1],createCategory:[names],renameCategory:[{}],
    setCategoryActive:[{}],record:[draft],history:[],get:[1],voidExpense:[cancel],summarize:[]}
  for(const [key,args] of Object.entries(calls))fail(api[key](...args),'FORBIDDEN')
}
function restricted(r,denied){
  return createExpenseService(r.db,{requirePermission(key){
    if(denied(key)) throw Error('private policy details')
    return r.perms.requirePermission(key)
  }})
}
test('real logins bind recording and cancellation to different employees and protect all ten calls',async t=>{
  const r=shop(t),password=randomUUID()
  r.db.prepare('UPDATE users SET password_hash=?').run(await hashPassword(password))
  const auth=createAuthService(r.db)
  const api=createExpenseService(r.db,createPermissionService(auth,createPolicy(false,'pro')))
  async function login(username){
    await auth.logout()
    assert.ok((await auth.login({username,password})).ok)
  }
  try{
    assert.ok(Object.isFrozen(api))
    deny(api)
    await login('cashier');deny(api)
    await login('manager')
    const recorded=ok(api.record(decimal('١٢٫٥٠')))
    assert.deepEqual(recorded.recordedBy,{id:2,displayName:'Manager'})
    assert.equal(ok(api.summarize()).totalMinor,1250)
    auth.systemLock();deny(api)
    await login('owner')
    const saved=ok(api.voidExpense(cancel))
    assert.deepEqual(saved.voidInfo.by,{id:1,displayName:'Owner'})
    assert.deepEqual(saved.recordedBy,recorded.recordedBy)
    assert.equal(ok(api.history({status:'voided'})).items.length,1)
    assert.equal(ok(api.summarize()).totalMinor,0)
    await auth.logout();deny(api)
  }finally{auth.dispose()}
})
test('Standard and packaged Pro preview are denied',t=>{
  for(const r of [shop(t,'standard'),shop(t,'pro',true)]){
    deny(r.api)
    assert.deepEqual(rows(r.db),[])
  }
})
test('missing base, financial and void permissions are checked independently',t=>{
  const r=shop(t)
  deny(restricted(r,k=>k==='expenses.manage'))
  const basic=restricted(r,k=>k==='expenses.financial')
  ok(basic.listCategories())
  ok(basic.record(draft))
  for(const result of [basic.get(1),basic.history(),basic.summarize(),basic.voidExpense(cancel)])fail(result,'FORBIDDEN')
  const noVoid=restricted(r,k=>k==='expenses.void')
  assert.equal(ok(noVoid.get(1)).amountMinor,1250)
  fail(noVoid.voidExpense(cancel),'FORBIDDEN')
  assert.equal(ok(noVoid.summarize()).totalMinor,1250)
})
test('category conflicts, stale edits and inactive assignments are preserved through service',t=>{
  const {api}=shop(t)
  const c=ok(api.createCategory(names))
  fail(api.createCategory(names),'DUPLICATE_CATEGORY')
  const edited=ok(api.renameCategory({expected:c,names:{...names,nameEn:'Petrol'}}))
  fail(api.setCategoryActive({expected:c,active:false}),'STALE_RECORD')
  const archived=ok(api.setCategoryActive({expected:edited,active:false}))
  fail(api.record({...draft,categoryId:c.id}),'INACTIVE')
  assert.deepEqual(ok(api.getCategory(c.id)),archived)
  assert.ok(ok(api.setCategoryActive({expected:archived,active:true})).active)
})
test('exact decimal input honors shop precision and preserves minor unit callers',t=>{
  const {api,db}=shop(t)
  for(const amount of ['12.50','١٢٫٥','۱۲٫۵۰'])assert.equal(ok(api.record(decimal(amount))).amountMinor,1250)
  assert.equal(ok(api.record(draft)).amountMinor,1250)
  for(const amount of ['0','1.001','1e3','-1','90071992547409.92',12.5])
    fail(api.record(decimal(amount)),'INVALID_AMOUNT')
  db.exec("UPDATE settings SET value='3' WHERE key='currency.decimal_places'")
  assert.equal(ok(api.record(decimal('0.001'))).amountMinor,1)
  db.exec("UPDATE settings SET value='invalid' WHERE key='currency.decimal_places'")
  fail(api.record(decimal('12')),'FAILED')
})
test('forged identities, mixed amounts, accessors and extra arguments fail without writes',t=>{
  const {api,db}=shop(t)
  for(const extra of [{userId:2},{recordedBy:1},{role:'admin'},{amount:'2'},{isPro:true}])fail(api.record({...draft,...extra}))
  let called=false
  fail(api.record({...decimal('1'),get amount(){called=true;return '2'}}))
  fail(api.record(draft,1))
  assert.equal(called,false)
  assert.deepEqual(rows(db),[])
  ok(api.record(draft))
  fail(api.voidExpense({...cancel,voidedBy:3}))
  fail(api.voidExpense({...cancel,reason:' '}),'INVALID_REASON')
  assert.equal(ok(api.get(1)).voidInfo,null)
})
test('live account deactivation, demotion and password change block cached sessions',t=>{
  const r=shop(t)
  for(const sql of ['is_active=0','is_active=1,must_change_password=1',"must_change_password=0,role_id=(SELECT id FROM roles WHERE code='cashier')"]){
    r.db.exec('UPDATE users SET '+sql+' WHERE id=1')
    deny(r.api)
  }
})
test('replacing a login between service and repository rejects the same employee',t=>{
  const r=shop(t)
  let first=true
  const api=restricted(r,()=>{
    if(!first)r.state.user={...r.state.user}
    first=false
    return false
  })
  fail(api.record(draft),'FORBIDDEN')
  assert.deepEqual(rows(r.db),[])
})
test('revoking void permission before commit restores the original total',t=>{
  const r=shop(t)
  ok(r.api.record(draft))
  let revoked=false
  const api=restricted(r,k=>revoked && k==='expenses.void')
  r.db.function('revoke_void',()=>{revoked=true;return 1})
  r.db.exec('CREATE TEMP TRIGGER changed AFTER UPDATE ON expenses BEGIN SELECT revoke_void(); END')
  fail(api.voidExpense(cancel),'FORBIDDEN')
  assert.equal(ok(api.get(1)).voidInfo,null)
  assert.equal(ok(api.summarize()).totalMinor,1250)
})
test('financial permission loss after the read snapshot withholds results',t=>{
  const r=shop(t)
  ok(r.api.record(draft))
  for(const read of [api=>api.get(1),api=>api.history(),api=>api.summarize()]){
    let entered=false
    const api=restricted(r,k=>{
      if(r.db.isTransaction)entered=true
      return entered && !r.db.isTransaction && k==='expenses.financial'
    })
    fail(read(api),'FORBIDDEN')
    assert.equal(r.db.isTransaction,false)
  }
})
test('login change on category creation rolls back the category',t=>{
  const r=shop(t)
  r.db.function('relogin',()=>{r.state.user={...r.state.user};return 1})
  r.db.exec('CREATE TEMP TRIGGER changed AFTER INSERT ON expense_categories BEGIN SELECT relogin(); END')
  fail(r.api.createCategory(names),'FORBIDDEN')
  assert.deepEqual(ok(r.api.listCategories({search:'Fuel'})),[])
})
