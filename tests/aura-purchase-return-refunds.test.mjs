import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { runMigrations } from '../src/main/database/migrate.ts'
import { createPolicy } from '../src/main/editionPolicy.ts'
import { createPermissionService } from '../src/main/services/permissionService.ts'
import { createPurchaseRepository, createPurchaseReturnRepository } from "../src/main/database/purchaseRepository.ts"

function shop(t,file=":memory:"){
  const db=new DatabaseSync(file)
  t.after(()=>db.close())
  db.exec('PRAGMA foreign_keys=ON')
  runMigrations(db)
  db.exec(`INSERT INTO users(id,role_id,username,display_name,password_hash)
    SELECT 1,id,'owner','Owner','test' FROM roles WHERE code='admin';
    INSERT INTO suppliers(name,phone) VALUES('نور','01012345678'),('Delta',NULL);
    INSERT INTO products(name_en) VALUES('Ring'),('Ribbon');
    INSERT INTO product_variants(product_id,unit_id,sku,barcode,cost_minor,price_minor)
      SELECT 1,id,'R','0012',80,200 FROM units WHERE code='pcs';
    INSERT INTO product_variants(product_id,unit_id,sku,name_en,cost_minor,price_minor)
      SELECT 2,id,'B','Blue',300,500 FROM units WHERE code='m';`)
  const state={status:'authenticated',user:{id:1,role:'admin'}}
  const auth={getStateForAuthorization:()=>state}
  const perms=createPermissionService(auth,createPolicy(false,'pro'))
  const draft={supplierId:1,supplierInvoiceNo:'A1',discountMinor:30,lines:[
    {variantId:1,quantity:'2',unitCostMinor:100,discountMinor:20},
    {variantId:2,quantity:'١٫٢٥',unitCostMinor:302,discountMinor:0}]}
  db.exec(`INSERT INTO categories(name_ar) VALUES('أقمشة');
    UPDATE products SET name_ar='شريط',category_id=1 WHERE id=2;
    INSERT INTO product_variants(product_id,unit_id,sku,barcode,name_ar,cost_minor,price_minor)
      SELECT 2,id,'0012','X-03','أحمر',250,420 FROM units WHERE code='m'`)
  return {db,auth,perms,state,draft,...createPurchaseRepository(db,perms),...createPurchaseReturnRepository(db,perms)}
}
function ok(result){assert.equal(result.ok,true,JSON.stringify(result));return result.data}
function fail(result,code='INVALID_INPUT'){assert.deepEqual(result,{ok:false,code})}

function request(repo,draft=repo.draft) {
  return {draft,expected:ok(repo.quotePurchase(draft)),payments:[]}
}
const part=(amountMinor,method='cash',reference=null)=>({method,amountMinor,reference})
const post=(r,payments=[])=>ok(r.postPurchase({...request(r),payments}))
const full={purchaseId:1,selection:{mode:'full'}}
const pick=(itemId,quantityScaled)=>({itemId,quantityScaled})
const partial=(...lines)=>({purchaseId:1,selection:{mode:'partial',lines}})
const one=partial(pick(1,1))
const read=r=>ok(r.lookup({purchaseId:1}))
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const prepare=(r,draft=full)=>({...draft,expected:ok(r.quote(draft)),reason:'  مقاس خاطئ  ',refunds:[]})
const ledger=db=>['purchases','purchase_items','supplier_payments','stock_movements',
  'inventory_balances','purchase_balances','supplier_balances'].map(name=>db.prepare('SELECT * FROM '+name+' ORDER BY 1').all())

function pending(t){
  const r=shop(t)
  post(r,[part(300)])
  ok(r.post(prepare(r)))
  return r
}
const settle=(expectedPendingMinor,...refunds)=>({purchaseId:1,expectedPendingMinor,refunds})
function reject(r,method,input,code){
  const before=ledger(r.db)
  fail(r[method](input),code)
  assert.equal(r.db.isTransaction,false)
  assert.deepEqual(ledger(r.db),before)
}
const split=[part(40),part(60,'card','C1'),part(70,'transfer','T2'),part(130,'wallet','W3')]
test('immediate collection splits the entitlement across four methods and records references',t=>{
  const r=shop(t)
  post(r,[part(300)])
  const receipt=ok(r.post({...prepare(r),refunds:split}))
  assert.deepEqual([receipt.receivedMinor,receipt.pendingMinor,receipt.balanceMinor],[300,0,0])
  const rows=ok(r.listPurchasePayments({purchaseId:1,direction:'refund'})).items.reverse()
  assert.deepEqual(rows.map(row=>row.id),receipt.refundIds)
  assert.deepEqual(rows.map(({amountMinor,method,reference})=>({amountMinor,method,reference})),split)
  assert.equal(read(r).refundedMinor,300)
  assert.equal(ledger(r.db)[6][0].balance_minor,0)
})
test('partial receipt followed by manager settlement never moves inventory again',t=>{
  const r=shop(t)
  post(r,[part(300)])
  const first=ok(r.post({...prepare(r),refunds:split.slice(0,2)}))
  assert.equal(first.pendingMinor,200)
  const before=ledger(r.db)
  r.db.exec(`INSERT INTO users(id,role_id,username,display_name,password_hash)
    SELECT 2,id,'manager','Manager','hash' FROM roles WHERE code='manager'`)
  r.state.user={id:2,role:'manager'}
  const last=ok(r.receive(settle(200,...split.slice(2))))
  assert.deepEqual([last.receivedMinor,last.pendingMinor,last.balanceMinor],[200,0,0])
  const after=ledger(r.db)
  for(const i of [0,1,3,4])assert.deepEqual(after[i],before[i])
  assert.deepEqual(after[2].slice(-2).map(p=>p.user_id),[2,2])
  reject(r,'receive',settle(0,part(1)),'INVALID_PAYMENT')
})
test('later partial settlement and stale retry',t=>{
  const r=pending(t),input=settle(300,part(20),part(30,'wallet'))
  assert.equal(ok(r.receive(input)).pendingMinor,250)
  reject(r,'receive',input,'STALE_RECORD')
  assert.equal(ok(r.receive(settle(250,part(250)))).balanceMinor,0)
})
test('invoice entitlement remains independent of another payable to the same supplier',t=>{
  const r=pending(t)
  r.draft.supplierInvoiceNo='A2'
  post(r)
  assert.equal(ledger(r.db)[6][0].balance_minor,228)
  reject(r,'receive',{...settle(0,part(1)),purchaseId:2},'INVALID_PAYMENT')
  ok(r.receive(settle(300,part(300))))
  assert.equal(ledger(r.db)[6][0].balance_minor,528)
})
test('a later return may also collect earlier unpaid credit on this invoice',t=>{
  const r=shop(t);post(r,[part(528)])
  ok(r.post(prepare(r,one)))
  const input=prepare(r,one)
  assert.equal(input.expected.newRefundMinor,85)
  assert.equal(ok(r.post({...input,refunds:[part(170)]})).pendingMinor,0)
})
test('over-refund on posting reverses return rows and stock, including a one-unit excess',t=>{
  const r=shop(t);post(r,[part(500)])
  const input=prepare(r,one)
  reject(r,'post',{...input,refunds:[part(50),part(8)]},'INVALID_PAYMENT')
  assert.equal(ok(r.post({...input,refunds:[part(57)]})).balanceMinor,0)
})
test('unsafe amounts, invalid methods, sparse splits and forged employee values fail closed',t=>{
  const r=pending(t)
  for(const refunds of [[],[part(0)],[part(-1)],[part(1.5)],[part(1,'voucher')],
    [part(1,'cash',' ')],[part(1,'card','x'.repeat(101))],[part(2**53)],[part(1),part(Number.MAX_SAFE_INTEGER)],
    [part(299),part(2)],Array(2),Array(11).fill(part(1)),[{...part(1),employeeId:2}]]){
    reject(r,'receive',settle(300,...refunds),'INVALID_PAYMENT')
  }
  reject(r,'receive',{...settle(300),refunds:Array(1)},'INVALID_PAYMENT')
  reject(r,'receive',{...settle(300,part(1)),userId:2},'INVALID_INPUT')
  reject(r,'receive',settle(-1,part(1)),'INVALID_INPUT')
  reject(r,'receive',{...settle(300,part(1)),purchaseId:99},'NOT_FOUND')
})
for(const method of ['post','receive'])test('second receipt failure rolls back '+method,t=>{
  const r=shop(t);post(r,[part(300)])
  const draft=prepare(r)
  if(method==='receive')ok(r.post(draft))
  const input=method==='post'?{...draft,refunds:split}:settle(300,...split)
  r.db.exec(`CREATE TEMP TRIGGER fault AFTER INSERT ON supplier_payments WHEN NEW.method='card'
    BEGIN SELECT RAISE(FAIL,'private detail'); END`)
  reject(r,method,input,'FAILED')
  r.db.exec('DROP TRIGGER fault')
  assert.equal(ok(r[method](input)).pendingMinor,0)
})
test('deferred commit failure undoes all receipts',t=>{
  const r=pending(t)
  r.db.exec(`CREATE TABLE broken(id INTEGER REFERENCES purchases(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TEMP TRIGGER late AFTER INSERT ON supplier_payments BEGIN INSERT INTO broken VALUES(-1); END`)
  reject(r,'receive',settle(300,...split),'FAILED')
  assert.deepEqual(r.db.prepare('PRAGMA foreign_key_check').all(),[])
})
test('revocation before commit rolls back settlement and blocks further attempts',t=>{
  const r=pending(t)
  r.db.function('revoke_access',()=>{r.state.user.role='cashier';return 1})
  r.db.exec('CREATE TEMP TRIGGER revoke_staff AFTER INSERT ON supplier_payments BEGIN SELECT revoke_access(); END')
  reject(r,'receive',settle(300,...split),'FORBIDDEN')
  reject(r,'receive',settle(300,...split),'FORBIDDEN')
})
test('independent connections serialize writes and reject the losing balance snapshot',()=>{
  const dir=mkdtempSync(join(tmpdir(),'aura-refund-')),file=join(dir,'shop.db')
  const cleanup=[]
  try{
    const r=shop({after:fn=>cleanup.push(fn)},file)
    post(r,[part(300)]);ok(r.post(prepare(r)))
    const db=new DatabaseSync(file)
    cleanup.push(()=>db.close())
    db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0')
    const other=createPurchaseReturnRepository(db,r.perms),input=settle(300,part(100))
    r.db.exec('BEGIN IMMEDIATE')
    fail(other.receive(input),'BUSY')
    fail(r.receive(input),'BUSY')
    assert.ok(r.db.isTransaction)
    r.db.exec('ROLLBACK')
    ok(r.receive(input))
    fail(other.receive(input),'STALE_RECORD')
    assert.equal(ok(other.receive(settle(200,part(200)))).pendingMinor,0)
  }finally{
    for(const close of cleanup.reverse())close()
    rmSync(dir,{recursive:true,force:true,maxRetries:8,retryDelay:100})
  }
})
