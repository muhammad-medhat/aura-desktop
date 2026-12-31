import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync,rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { runMigrations,backupMigrations } from '../src/main/database/migrate.ts'
import { createSupplierRepository } from '../src/main/database/supplierRepository.ts'
import { createPermissionService } from '../src/main/services/permissionService.ts'
import { createPolicy } from '../src/main/editionPolicy.ts'

function setup(t,legacy=false){
  const root=mkdtempSync(join(tmpdir(),'aura-supplier-'))
  const file=join(root,'store.db')
  const db=new DatabaseSync(file)
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true,maxRetries:5})})
  db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0')
  if(legacy){
    for(const m of backupMigrations.slice(0,17)) db.exec(m.sql)
    db.exec('PRAGMA user_version=17')
  }else runMigrations(db)
  db.prepare("INSERT INTO users(id,role_id,username,display_name,password_hash) SELECT 1,id,'owner','Owner','test' FROM roles WHERE code='admin'").run()
  const state={status:'authenticated',user:{id:1,role:'admin'},mustChangePassword:false}
  const auth={getStateForAuthorization:()=>state}
  const permissions=createPermissionService(auth,createPolicy(false,'pro'))
  return {db,file,state,auth,permissions,...createSupplierRepository(db,permissions)}
}
const draft=phone=>({mode:'create',values:{name:'  نور Noor  ',phone,address:' ',notes:'  Main  '}})
const rows=db=>db.prepare('SELECT * FROM suppliers ORDER BY id').all()
function ok(r){assert.equal(r.ok,true,JSON.stringify(r));return r.data}
function fail(r,code){assert.deepEqual(r,{ok:false,code})}

function edit(expected, changes={}) {
  const {name,phone,address,notes}=expected
  return {mode:'edit',expected,values:{name,phone,address,notes,...changes}}
}
function fixture(t){
  const r=setup(t)
  const s=ok(r.saveSupplier(draft('01012345678')))
  return {...r,s}
}
test('edit keeps identity, trims fields, accepts own formatted phone and releases cleared phone',t=>{
  const {s,saveSupplier,getSupplier}=fixture(t)
  const a=ok(saveSupplier(edit(s,{name:'  Delta دلتا ',phone:'٠١٠ ۱۲۳۴-5678',address:' Cairo ',notes:' '})))
  assert.deepEqual(a,{...s,name:'Delta دلتا',address:'Cairo',notes:null})
  assert.deepEqual(ok(getSupplier(s.id)),a)
  const b=ok(saveSupplier(edit(a,{phone:null})))
  assert.equal(b.phone,null)
  assert.notEqual(ok(saveSupplier(draft(s.phone))).id,s.id)
  assert.equal(ok(saveSupplier(edit(b,{phone:'۰۰۲۰ ١٠٩٨٧٦٥٤٣٢'}))).phone,'+201098765432')
})
test('conflicts with active and archived owners are atomic',t=>{
  const {s,db,saveSupplier}=fixture(t)
  const other=ok(saveSupplier(draft('+201098765432')))
  for(const active of [1,0]){
    db.prepare('UPDATE suppliers SET is_active=? WHERE id=?').run(active,other.id)
    const before=rows(db)
    fail(saveSupplier(edit(s,{name:'Changed',phone:'٠٠٢٠ ۱۰۹۸۷۶۵۴۳۲'})),'DUPLICATE_PHONE')
    assert.deepEqual(rows(db),before)
  }
})
test('all snapshot fields participate, inactive and missing records are protected',t=>{
  const {s,db,saveSupplier}=fixture(t)
  for(const change of [{name:'X'},{address:'X'},{phone:null},{notes:null},{active:false},{createdAt:'2000-01-01'}]){
    fail(saveSupplier(edit({...s,...change})),'STALE_RECORD')
  }
  fail(saveSupplier(edit({...s,id:999})),'NOT_FOUND')
  db.exec('UPDATE suppliers SET is_active=0')
  fail(saveSupplier(edit(s)),'STALE_RECORD')
  fail(saveSupplier(edit({...s,active:false})),'INACTIVE')
})
test('reject malformed edits and never execute a getter',t=>{
  const {s,db,saveSupplier}=fixture(t)
  const before=rows(db)
  let called=false
  for(const v of [{name:' '},{name:'x'.repeat(151)},{address:'x'.repeat(301)},{notes:'x'.repeat(1001)},
    {notes:'a\0b'},{address:3},{active:true},{id:1},{name:'a\u202eb'}]){
    fail(saveSupplier(edit(s,v)),'INVALID_INPUT')
  }
  for(const expected of [null,{}, {...s,id:0},{...s,phone:undefined},{...s,active:1},
    {...s,get name(){called=true;return 'bad'}},new Proxy(s,{})]){
    fail(saveSupplier({...edit(s),expected}),'INVALID_INPUT')
  }
  fail(saveSupplier(edit(s,{phone:'1234'})),'INVALID_PHONE')
  assert.equal(called,false)
  assert.deepEqual(rows(db),before)
})
test('two connections prevent lost edits and respect caller transactions',t=>{
  const {s,db,file,permissions,saveSupplier,getSupplier}=fixture(t)
  const second=new DatabaseSync(file)
  try {
    second.exec('PRAGMA busy_timeout=0')
    const r=createSupplierRepository(second,permissions)
    const old=ok(r.getSupplier(s.id))
    db.exec('BEGIN IMMEDIATE')
    fail(saveSupplier(edit(s)),'BUSY')
    assert.ok(db.isTransaction)
    fail(r.saveSupplier(edit(old,{notes:'Second'})),'BUSY')
    db.exec('ROLLBACK')
    const first=ok(saveSupplier(edit(s,{address:'Alexandria'})))
    fail(r.saveSupplier(edit(old,{notes:'Second'})),'STALE_RECORD')
    assert.deepEqual(ok(getSupplier(s.id)),first)
  } finally {second.close()}
})
test('rollback after write failure and failed readback',t=>{
  const {s,db,saveSupplier}=fixture(t)
  const before=rows(db)
  for(const action of ["SELECT RAISE(FAIL,'injected')","UPDATE suppliers SET notes='wrong' WHERE id=NEW.id"]){
    db.exec('CREATE TEMP TRIGGER fault AFTER UPDATE OF name ON suppliers BEGIN '+action+'; END')
    fail(saveSupplier(edit(s,{name:'New'})),'FAILED')
    assert.equal(db.isTransaction,false)
    assert.deepEqual(rows(db),before)
    db.exec('DROP TRIGGER fault')
  }
  ok(saveSupplier(edit(s,{name:'Retry'})))
})
test('Standard and revoked sessions cannot change profiles',t=>{
  const {s,db,auth,state,saveSupplier}=fixture(t)
  const before=rows(db)
  const standard=createSupplierRepository(db,createPermissionService(auth,createPolicy(false,'standard')))
  fail(standard.saveSupplier(edit(s,{name:'Denied'})),'FORBIDDEN')
  db.function('revoke_supplier',()=>{state.mustChangePassword=true;return 1})
  db.exec('CREATE TEMP TRIGGER revoke AFTER UPDATE ON suppliers BEGIN SELECT revoke_supplier(); END')
  fail(saveSupplier(edit(s,{name:'Denied'})),'FORBIDDEN')
  assert.deepEqual(rows(db),before)
  assert.equal(db.isTransaction,false)
})
test('renaming preserves historical snapshots, stock, line items, payments and balances',t=>{
  const {s,db,saveSupplier}=fixture(t)
  db.exec(`INSERT INTO products(id,name_en) VALUES(1,'Ring');
    INSERT INTO product_variants(id,product_id,unit_id,sku,cost_minor,price_minor)
      SELECT 1,1,id,'R',500,750 FROM units WHERE code='pcs';
    INSERT INTO purchases(id,invoice_no,supplier_id,supplier_name,supplier_invoice_no,user_id)
      SELECT 1,'P1',id,name,'EXT1',1 FROM suppliers;
    INSERT INTO stock_movements(id,variant_id,user_id,movement_type,quantity_change_scaled) VALUES(1,1,1,'purchase',2);
    INSERT INTO purchase_items(purchase_id,variant_id,movement_id,sku,item_name,unit_code,
      quantity_scaled,unit_cost_minor,gross_minor,discount_minor) VALUES(1,1,1,'R','Ring','pcs',2,500,1000,100);
    INSERT INTO supplier_payments(purchase_id,user_id,direction,method,amount_minor)
      VALUES(1,1,'payment','cash',300)`)
  const history=()=>['purchases','stock_movements','purchase_items','supplier_payments','purchase_balances','supplier_balances']
    .map(table=>db.prepare('SELECT * FROM '+table).all())
  const before=history()
  assert.equal(before[0][0].supplier_name,s.name)
  ok(saveSupplier(edit(s,{name:'New Name',phone:'01199998888'})))
  assert.deepEqual(history(),before)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
})
