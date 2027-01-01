import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {runMigrations} from '../../src/main/database/migrate.ts'
import {createPolicy} from '../../src/main/editionPolicy.ts'
import {createPermissionService} from '../../src/main/services/permissionService.ts'
import {record,summary,voidExpense} from './reference.mjs'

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
  return {db,perms,state}
}
const draft={categoryId:1,expenseDate:'2024-02-29',amountMinor:1250,method:'cash',description:'إيجار المحل',reference:null}
const rows=r=>r.db.prepare('SELECT * FROM expenses ORDER BY id').all()
test('ten bilingual defaults, reserved inactive names and category history',t=>{
  const r=shop(t)
  assert.equal(r.db.prepare('SELECT count(*) n FROM expense_categories WHERE name_ar IS NOT NULL AND name_en IS NOT NULL').get().n,10)
  record(r,draft)
  r.db.exec('UPDATE expense_categories SET is_active=0 WHERE id=1')
  assert.throws(()=>r.db.exec("INSERT INTO expense_categories(name_en) VALUES('RENT')"),/UNIQUE/)
  assert.throws(()=>r.db.exec("INSERT INTO expense_categories(name_ar) VALUES('الإيجار')"),/UNIQUE/)
  assert.throws(()=>record(r,draft),/Inactive/)
  assert.throws(()=>record(r,{...draft,categoryId:999}),/Inactive/)
  assert.throws(()=>r.db.exec('DELETE FROM expense_categories WHERE id=1'),/FOREIGN KEY/)
  assert.equal(summary(r).totalMinor,1250)
  r.db.exec('UPDATE expense_categories SET is_active=1 WHERE id=1')
  record(r,draft)
})
test('all four methods reconcile to the daily view and every group total',t=>{
  const r=shop(t)
  for(const method of ['cash','card','transfer','wallet'])record(r,{...draft,method,reference:'R1'})
  const s=summary(r)
  assert.equal(s.totalMinor,5000)
  for(const map of Object.values(s.groups)){
    assert.equal([...map.values()].reduce((n,b)=>n+b.totalMinor,0),5000)
    assert.equal([...map.values()].reduce((n,b)=>n+b.count,0),4)
  }
  assert.equal(r.db.prepare('SELECT sum(total_minor) n FROM expense_daily_totals').get().n,5000)
  assert.equal(summary(r,{method:'card'}).totalMinor,1250)
})
test('inclusive local business dates intersect employee and category filters',t=>{
  const r=shop(t)
  record(r,{...draft,expenseDate:'2024-02-28'})
  r.state.user={id:2,role:'manager'}
  record(r,{...draft,categoryId:2})
  record(r,{...draft,categoryId:2,expenseDate:'2024-03-01'})
  assert.equal(summary(r,{from:'2024-02-29',to:'2024-02-29',employeeId:2,categoryId:2}).count,1)
  assert.equal(summary(r,{from:'2024-02-29',employeeId:1}).totalMinor,0)
  assert.throws(()=>summary(r,{from:'2024-03-01',to:'2024-02-29'}))
})
test('unsafe amounts, invalid dates, spoofed identity and unsupported methods fail',t=>{
  const r=shop(t)
  for(const patch of [{userId:2},{amountMinor:0},{amountMinor:-1},{amountMinor:1.5},{amountMinor:2**53},
    {expenseDate:'2025-02-29'},{expenseDate:'2024-04-31'},{method:'credit'},{description:' '},{reference:''}])
    assert.throws(()=>record(r,{...draft,...patch}))
  assert.deepEqual(rows(r),[])
  assert.equal(r.db.isTransaction,false)
})
test('void preserves author, reason and timestamp and excludes the expense from totals',t=>{
  const r=shop(t),id=record(r,draft)
  r.state.user={id:2,role:'manager'}
  assert.throws(()=>voidExpense(r,id,' '))
  voidExpense(r,id,'Duplicate receipt')
  const [x]=rows(r)
  assert.deepEqual([x.user_id,x.voided_by,x.amount_minor,x.void_reason],[1,2,1250,'Duplicate receipt'])
  assert.ok(x.created_at && x.voided_at)
  assert.throws(()=>voidExpense(r,id,'again'))
  assert.equal(summary(r).totalMinor,0)
  assert.deepEqual(r.db.prepare('SELECT * FROM expense_daily_totals').all(),[])
})
test('posted expense cannot be edited, replaced or deleted',t=>{
  const r=shop(t)
  record(r,draft)
  for(const sql of ['UPDATE expenses SET amount_minor=1','DELETE FROM expenses',
    'INSERT OR REPLACE INTO expenses SELECT * FROM expenses'])assert.throws(()=>r.db.exec(sql))
  assert.equal(summary(r).totalMinor,1250)
})
test('summary rejects cumulative unsafe integers',t=>{
  const r=shop(t)
  record(r,{...draft,amountMinor:Number.MAX_SAFE_INTEGER})
  record(r,{...draft,amountMinor:1})
  assert.throws(()=>summary(r),/AMOUNT_OVERFLOW/)
})
test('Standard, packaged preview, cashier and locked sessions cannot read or write',t=>{
  const cashier=shop(t),locked=shop(t)
  cashier.state.user={id:3,role:'cashier'}
  locked.state.status='locked'
  for(const r of [shop(t,'standard'),shop(t,'pro',true),cashier,locked]){
    assert.throws(()=>summary(r),/FORBIDDEN/)
    assert.throws(()=>record(r,draft),/FORBIDDEN/)
    assert.throws(()=>voidExpense(r,1,'Wrong category'),/FORBIDDEN/)
  }
})
test('session change before commit rolls back the inserted row',t=>{
  const r=shop(t)
  r.db.function('switch_login',()=>{r.state.user={...r.state.user};return 1})
  r.db.exec('CREATE TEMP TRIGGER changed AFTER INSERT ON expenses BEGIN SELECT switch_login(); END')
  assert.throws(()=>record(r,draft),/FORBIDDEN/)
  assert.deepEqual(rows(r),[])
})
test('caller transaction survives and deferred failure rolls back cleanly',t=>{
  const r=shop(t)
  r.db.exec('BEGIN')
  assert.throws(()=>record(r,draft),/BUSY/)
  assert.ok(r.db.isTransaction)
  r.db.exec(`ROLLBACK;
    CREATE TABLE broken(id INTEGER REFERENCES expenses(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TEMP TRIGGER fault AFTER INSERT ON expenses BEGIN INSERT INTO broken VALUES(-1); END`)
  assert.throws(()=>record(r,draft),/FOREIGN KEY/)
  assert.equal(r.db.isTransaction,false)
  assert.deepEqual(rows(r),[])
  r.db.exec('DROP TRIGGER fault')
  record(r,draft)
  assert.deepEqual(r.db.prepare('PRAGMA foreign_key_check').all(),[])
})
