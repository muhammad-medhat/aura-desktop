import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { createAuthRepository } from '../src/main/database/authRepository.ts'
import { createSessionManager } from '../src/main/services/sessionManager.ts'
import { runMigrations } from '../src/main/database/migrate.ts'
import { createSupplierService } from '../src/main/services/supplierService.ts'
import { createPermissionService } from '../src/main/services/permissionService.ts'
import { createPolicy } from '../src/main/editionPolicy.ts'

const draft=(phone='٠١٠ ۱۲۳۴-5678')=>({mode:'create',values:{
  name:'  نور Noor  ',phone,address:' Private address ',notes:' Private note '
}})
function ok(result){assert.equal(result.ok,true,JSON.stringify(result));return result.data}
function fail(result,code='FORBIDDEN'){assert.deepEqual(result,{ok:false,code})}
function setup(t,role='admin'){
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  db.exec('PRAGMA foreign_keys=ON')
  runMigrations(db)
  db.prepare("INSERT INTO users(id,role_id,username,display_name,password_hash) SELECT 1,id,'staff','Staff','test' FROM roles WHERE code=?").run(role)
  const state={status:'authenticated',user:{id:1,role},mustChangePassword:false}
  const auth={getStateForAuthorization:()=>state}
  const permissions=createPermissionService(auth,createPolicy(false,'pro'))
  const api=createSupplierService(db,permissions)
  return {db,state,auth,permissions,api}
}
function denied(api){
  fail(api.saveSupplier(draft()))
  fail(api.getSupplier(99))
  fail(api.listSuppliers())
  fail(api.lookupSuppliers({search:'نور'}))
  fail(api.setSupplierActive({expected:null,active:false}))
  fail(api.getSupplierBalance(99))
  fail(api.getSupplierPurchases({supplierId:99}))
}
for(const role of ['admin','manager']){
  test(role+' can manage suppliers and purchase lookup exposes only active, minimal matches',t=>{
    const {api}=setup(t,role)
    assert.ok(Object.isFrozen(api))
    assert.equal(Object.keys(api).length,7)
    const s=ok(api.saveSupplier(draft()))
    assert.equal(s.phone,'01012345678')
    assert.equal(s.address,'Private address')
    assert.deepEqual(ok(api.getSupplier(s.id)),s)
    assert.deepEqual(ok(api.listSuppliers({search:'NOOR'})).items,[s])
    assert.deepEqual(ok(api.lookupSuppliers({search:'٥٦٧٨'})),{
      items:[{id:s.id,name:'نور Noor',phoneLast4:'5678'}],more:false})
    assert.deepEqual(ok(api.lookupSuppliers({search:'01012'})).items,[])
    const updated=ok(api.saveSupplier({mode:'edit',expected:s,values:{...draft().values,name:'New'}}))
    fail(api.saveSupplier({mode:'edit',expected:s,values:draft().values}),'STALE_RECORD')
    const archived=ok(api.setSupplierActive({expected:updated,active:false}))
    assert.deepEqual(ok(api.lookupSuppliers({search:'New'})).items,[])
    fail(api.saveSupplier(draft('01012345678')),'DUPLICATE_PHONE')
    fail(api.saveSupplier({mode:'edit',expected:archived,values:draft().values}),'INACTIVE')
    assert.deepEqual(ok(api.setSupplierActive({expected:archived,active:true})),updated)
  })
}
test('Standard, packaged preview, cashier and invalid sessions cannot use any method',t=>{
  const {db,state,auth,api}=setup(t)
  for(const policy of [createPolicy(false,'standard'),createPolicy(true,'pro')]){
    denied(createSupplierService(db,createPermissionService(auth,policy)))
  }
  denied(setup(t,'cashier').api)
  for(const status of ['locked','anonymous','expired']){
    state.status=status
    denied(api)
  }
  state.status='authenticated'
  state.mustChangePassword=true
  denied(api)
  assert.equal(db.prepare('SELECT count(*) n FROM suppliers').get().n,0)
})
test('live account suspension, forced password change and role mismatch deny valid requests',t=>{
  const {db,api}=setup(t)
  const s=ok(api.saveSupplier(draft()))
  for(const update of ['is_active=0','is_active=1,must_change_password=1',
    "must_change_password=0,role_id=(SELECT id FROM roles WHERE code='manager')"]){
    db.exec('UPDATE users SET '+update)
    fail(api.getSupplier(s.id))
    fail(api.setSupplierActive({expected:s,active:false}))
    fail(api.saveSupplier(draft(null)))
    fail(api.getSupplierBalance(s.id))
  }
  assert.equal(db.prepare('SELECT is_active FROM suppliers').get().is_active,1)
})
test('balance and purchase permissions are independent and both protect history',t=>{
  const {db,api,permissions}=setup(t)
  const s=ok(api.saveSupplier(draft()))
  function without(key){
    return createSupplierService(db,{requirePermission(k){
      if(k===key)throw Error('internal')
      return permissions.requirePermission(k)
    }})
  }
  const noMoney=without('suppliers.balances'), noOrders=without('purchases.manage')
  fail(noMoney.getSupplierBalance(s.id))
  fail(noMoney.setSupplierActive({expected:s,active:false}))
  ok(noMoney.lookupSuppliers({search:'نور'}))
  ok(noOrders.getSupplierBalance(s.id))
  fail(noOrders.lookupSuppliers({search:'نور'}))
  for(const r of [noMoney,noOrders]) fail(r.getSupplierPurchases({supplierId:s.id}))
  denied(without('suppliers.manage'))
})
test('reject forged fields, invalid inputs, getter execution and extra arguments',t=>{
  const {api}=setup(t)
  let called=false
  for(const change of [{active:true},{name:' '},{balanceMinor:0},{employeeId:1},{role:'admin'}]){
    fail(api.saveSupplier({mode:'create',values:{...draft().values,...change}}),'INVALID_INPUT')
  }
  fail(api.saveSupplier({mode:'create',get values(){called=true}}),'INVALID_INPUT')
  assert.equal(called,false)
  fail(api.saveSupplier(draft('123')),'INVALID_PHONE')
  fail(api.lookupSuppliers({search:' '}),'INVALID_INPUT')
  fail(api.lookupSuppliers({search:'نور',active:false}),'INVALID_INPUT')
  fail(api.getSupplierPurchases({supplierId:1,limit:101}),'INVALID_INPUT')
  for(const method of Object.keys(api))fail(api[method](undefined,{id:1}),'INVALID_INPUT')
  assert.deepEqual(ok(api.listSuppliers()).items,[])
})
test('new login by same employee during registration rolls back and next call succeeds',t=>{
  const {api,db,state}=setup(t)
  db.function('relogin',()=>{state.user={...state.user};return 1})
  db.exec('CREATE TEMP TRIGGER switch AFTER INSERT ON suppliers BEGIN SELECT relogin(); END')
  fail(api.saveSupplier(draft()))
  assert.equal(db.isTransaction,false)
  assert.deepEqual(ok(api.listSuppliers()).items,[])
  db.exec('DROP TRIGGER switch')
  ok(api.saveSupplier(draft()))
})
test('session swap before repository entry or result release denies access',t=>{
  const {api,db,state,permissions}=setup(t)
  const s=ok(api.saveSupplier(draft()))
  for(const at of [2,3]){
    let calls=0
    const guarded=createSupplierService(db,{requirePermission(k){
      if(++calls===at)state.user={...state.user}
      return permissions.requirePermission(k)
    }})
    fail(guarded.getSupplier(s.id))
  }
})
test('storage errors are sanitized and caller transactions are preserved',t=>{
  const {api,db}=setup(t)
  db.exec('BEGIN')
  fail(api.saveSupplier(draft()),'BUSY')
  fail(api.listSuppliers(),'BUSY')
  assert.equal(db.isTransaction,true)
  db.exec("ROLLBACK; CREATE TEMP TRIGGER reject BEFORE INSERT ON suppliers BEGIN SELECT RAISE(ABORT,'secret details'); END")
  fail(api.saveSupplier(draft()),'FAILED')
  assert.equal(db.isTransaction,false)
})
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
test('debt and pending refunds block archival and financial history remains accessible after settlement',t=>{
  const {api,db}=setup(t,'manager')
  const s=ok(api.saveSupplier(draft()))
  stock(db)
  const p=purchase(db,s.id,'P1','EXT1')
  const archive=()=>api.setSupplierActive({expected:s,active:false})
  assert.equal(ok(api.getSupplierBalance(s.id)).owedMinor,900)
  fail(archive(),'UNSETTLED_INVOICES')
  pay(db,p,900)
  sendBack(db,p)
  assert.equal(ok(api.getSupplierBalance(s.id)).refundDueMinor,450)
  fail(archive(),'UNSETTLED_INVOICES')
  pay(db,p,450,'refund')
  ok(archive())
  const invoice=ok(api.getSupplierPurchases({supplierId:s.id})).items[0]
  assert.equal(invoice.balanceMinor,0)
  assert.equal(invoice.supplierInvoiceNo,'EXT1')
  assert.equal(invoice.supplierName,s.name)
  assert.equal(invoice.refundedMinor,450)
})
test('live session manager enforces idle lock, unlock, account changes and absolute expiry',t=>{
  const {db}=setup(t)
  const accounts=createAuthRepository(db)
  let now=0
  const sessions=createSessionManager(accounts,()=>now)
  t.after(()=>sessions.dispose())
  const api=createSupplierService(db,createPermissionService(
    {getStateForAuthorization:sessions.getState},createPolicy(false,'pro')))
  const signIn=()=>assert.ok(sessions.acceptVerified(sessions.beginAttempt(),accounts.findActiveById(1)))
  denied(api)
  signIn()
  const s=ok(api.saveSupplier(draft()))
  now+=31*60_000
  denied(api)
  assert.equal(sessions.getState().status,'locked')
  signIn()
  ok(api.getSupplierBalance(s.id))
  db.exec("UPDATE users SET display_name='Changed' WHERE id=1")
  fail(api.getSupplier(s.id))
  assert.equal(sessions.getState().status,'signedOut')
  signIn()
  now+=13*60*60_000
  denied(api)
  assert.equal(sessions.getState().status,'signedOut')
})
