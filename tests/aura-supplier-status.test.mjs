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
    for(const m of backupMigrations.slice(0,18)) db.exec(m.sql)
    db.exec('PRAGMA user_version=18')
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

function fixture(t){
  const r=setup(t)
  const s=ok(r.saveSupplier(draft('01012345678')))
  return {...r,s}
}
function stock(db){
  db.exec(`INSERT INTO products(id,name_en) VALUES(1,'Ring');
    INSERT INTO product_variants(id,product_id,unit_id,sku,cost_minor,price_minor)
    SELECT 1,1,id,'R',500,750 FROM units WHERE code='pcs'`)
}
function write(db,action){
  db.exec('BEGIN IMMEDIATE')
  try {const v=action(); db.exec('COMMIT'); return v}
  finally {if(db.isTransaction) db.exec('ROLLBACK')}
}
function purchase(db,id,no,external=null){
  return write(db,()=>{
    const key=db.prepare(`INSERT INTO purchases(invoice_no,supplier_id,supplier_name,supplier_invoice_no,user_id)
      SELECT ?,id,name,?,1 FROM suppliers WHERE id=?`).run(no,external,id).lastInsertRowid
    const m=db.prepare("INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled) VALUES(1,1,'purchase',2)").run().lastInsertRowid
    const item=db.prepare(`INSERT INTO purchase_items(purchase_id,variant_id,movement_id,sku,item_name,unit_code,
      quantity_scaled,unit_cost_minor,gross_minor,discount_minor) VALUES(?,1,?,'R','Ring','pcs',2,500,1000,100)`).run(key,m).lastInsertRowid
    return {key,item}
  })
}
function pay(db,p,amount,direction='payment'){
  db.prepare(`INSERT INTO supplier_payments(purchase_id,user_id,direction,method,amount_minor)
    VALUES(?,1,?,'cash',?)`).run(p.key,direction,amount)
}
function sendBack(db,p){
  write(db,()=>{
    const m=db.prepare("INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled) VALUES(1,1,'supplier_return',-1)").run().lastInsertRowid
    db.prepare(`INSERT INTO purchase_items(purchase_id,variant_id,movement_id,original_item_id,sku,item_name,unit_code,
      quantity_scaled,unit_cost_minor,gross_minor,discount_minor) VALUES(?,1,?,?,'R','Ring','pcs',1,500,500,50)`).run(p.key,m,p.item)
  })
}

const status=(expected,active=false)=>({expected,active})
const history=db=>['purchases','purchase_items','supplier_payments','stock_movements','purchase_balances']
  .map(table=>db.prepare('SELECT * FROM '+table).all())
test('archive and reactivate preserve identity, phone and history and control the picker',t=>{
  const {db,s,setSupplierActive,getSupplier,lookupSuppliers,saveSupplier}=fixture(t)
  stock(db)
  const p=purchase(db,s.id,'P1')
  pay(db,p,900)
  const before=history(db)
  const archived=ok(setSupplierActive(status(s)))
  assert.deepEqual(archived,{...s,active:false})
  assert.deepEqual(ok(getSupplier(s.id)),archived)
  assert.deepEqual(ok(setSupplierActive(status(archived))),archived)
  assert.deepEqual(ok(lookupSuppliers({search:'نور'})).items,[])
  fail(saveSupplier(draft(s.phone)),'DUPLICATE_PHONE')
  fail(setSupplierActive(status(s,true)),'STALE_RECORD')
  assert.deepEqual(ok(setSupplierActive(status(archived,true))),s)
  assert.equal(ok(lookupSuppliers({search:'نور'})).items[0].id,s.id)
  assert.deepEqual(history(db),before)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
})
test('an unpaid minor unit or pending refund blocks archival in SQL and repository',t=>{
  const {db,s,setSupplierActive}=fixture(t)
  stock(db)
  const p=purchase(db,s.id,'P')
  pay(db,p,899)
  function blocked(){
    fail(setSupplierActive(status(s)),'UNSETTLED_INVOICES')
    assert.throws(()=>db.exec('UPDATE suppliers SET is_active=0'),/Unsettled supplier invoices/)
    assert.equal(rows(db)[0].is_active,1)
  }
  blocked()
  pay(db,p,1)
  sendBack(db,p)
  pay(db,p,449,'refund')
  blocked()
  pay(db,p,1,'refund')
  ok(setSupplierActive(status(s)))
})
test('zero net balance across two open invoices is insufficient',t=>{
  const {db,s,setSupplierActive}=fixture(t)
  stock(db)
  const a=purchase(db,s.id,'A'), b=purchase(db,s.id,'B')
  pay(db,a,900);sendBack(db,a);pay(db,b,450)
  assert.equal(db.prepare('SELECT balance_minor FROM supplier_balances').get().balance_minor,0)
  fail(setSupplierActive(status(s)),'UNSETTLED_INVOICES')
  assert.throws(()=>db.exec('UPDATE suppliers SET is_active=0'),/Unsettled/)
})
test('inactive supplier cannot receive new orders or new original lines, returns and refunds still work',t=>{
  const {db,s,setSupplierActive}=fixture(t)
  stock(db)
  const p=purchase(db,s.id,'A')
  pay(db,p,900)
  const archived=ok(setSupplierActive(status(s)))
  assert.throws(()=>purchase(db,s.id,'B'),/Supplier unavailable/)
  const before=history(db)
  assert.throws(()=>write(db,()=>db.exec(`INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled) VALUES(1,1,'purchase',2);
    INSERT INTO purchase_items(purchase_id,variant_id,movement_id,sku,item_name,unit_code,quantity_scaled,unit_cost_minor,gross_minor,discount_minor)
    VALUES(1,1,last_insert_rowid(),'R','Ring','pcs',2,500,1000,100)`)),/Supplier unavailable/)
  assert.deepEqual(history(db),before)
  sendBack(db,p)
  pay(db,p,450,'refund')
  ok(setSupplierActive(status(archived,true)))
  purchase(db,s.id,'B')
})
test('schema 18 upgrade preserves archived debt and permits reactivation and settlement',t=>{
  const {db,getSupplier,setSupplierActive}=setup(t,true)
  db.exec("INSERT INTO suppliers(name,is_active) VALUES('Old',0)")
  stock(db)
  const p=purchase(db,1,'A')
  const before=history(db)
  runMigrations(db);runMigrations(db)
  assert.ok(db.prepare('PRAGMA user_version').get().user_version>=19)
  assert.deepEqual(history(db),before)
  const s=ok(getSupplier(1))
  assert.equal(s.active,false)
  pay(db,p,300)
  const active=ok(setSupplierActive(status(s,true)))
  fail(setSupplierActive(status(active)),'UNSETTLED_INVOICES')
  pay(db,p,600)
  ok(setSupplierActive(status(active)))
})
test('reject replacement, identity changes, hard delete and mismatched purchase snapshots',t=>{
  const {db}=fixture(t)
  for(const sql of ["INSERT OR REPLACE INTO suppliers(id,name) VALUES(1,'Other')",
    "UPDATE suppliers SET id=2","DELETE FROM suppliers",
    "INSERT INTO purchases(invoice_no,supplier_id,supplier_name,user_id) VALUES('P',1,'Wrong',1)"]){
    assert.throws(()=>db.exec(sql),/supplier/i)
  }
})
test('validate snapshot, target and authorization before changing status',t=>{
  const {s,db,auth,state,setSupplierActive}=fixture(t)
  for(const input of [null,status(s,1),{...status(s),id:1},status({...s,phone:'abc'}),
    status({...s,name:' '}),{expected:s,get active(){throw Error('getter')}}]){
    fail(setSupplierActive(input),'INVALID_INPUT')
  }
  fail(setSupplierActive(status({...s,id:99})),'NOT_FOUND')
  fail(setSupplierActive(status({...s,notes:null})),'STALE_RECORD')
  const standard=createSupplierRepository(db,createPermissionService(auth,createPolicy(false,'standard')))
  fail(standard.setSupplierActive(status(s)),'FORBIDDEN')
  state.mustChangePassword=true
  fail(setSupplierActive(status(s)),'FORBIDDEN')
  assert.equal(rows(db)[0].is_active,1)
})
test('rollback on failed readback and session revocation',t=>{
  const {s,db,state,setSupplierActive}=fixture(t)
  const before=rows(db)
  db.exec("CREATE TEMP TRIGGER fault AFTER UPDATE OF is_active ON suppliers BEGIN UPDATE suppliers SET notes='changed'; END")
  fail(setSupplierActive(status(s)),'FAILED')
  assert.deepEqual(rows(db),before)
  db.function('revoke',()=>{state.mustChangePassword=true;return 1})
  db.exec('DROP TRIGGER fault; CREATE TEMP TRIGGER revoked AFTER UPDATE ON suppliers BEGIN SELECT revoke(); END')
  fail(setSupplierActive(status(s)),'FORBIDDEN')
  assert.deepEqual(rows(db),before)
  assert.equal(db.isTransaction,false)
})
test('writer lock serializes purchase and archival across connections',t=>{
  const {db,file,s,permissions,setSupplierActive}=fixture(t)
  stock(db)
  const other=new DatabaseSync(file)
  try {
    other.exec('PRAGMA busy_timeout=0')
    const r=createSupplierRepository(other,permissions)
    db.exec('BEGIN IMMEDIATE')
    fail(setSupplierActive(status(s)),'BUSY')
    assert.ok(db.isTransaction)
    fail(r.setSupplierActive(status(s)),'BUSY')
    db.exec('ROLLBACK')
    purchase(db,s.id,'A')
    fail(r.setSupplierActive(status(s)),'UNSETTLED_INVOICES')
  }finally{other.close()}
})
