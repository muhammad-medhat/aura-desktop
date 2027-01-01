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
function unchanged(r,input,code){
  const before=ledger(r.db)
  fail(r.post(input),code)
  assert.equal(r.db.isTransaction,false)
  assert.deepEqual(ledger(r.db),before)
}
test('full return restores the previous stock level and preserves original supplier and product snapshots',t=>{
  const r=shop(t)
  r.db.exec("INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled) VALUES(2,1,'opening',375)")
  post(r,[part(300)])
  const input=prepare(r)
  const original=ledger(r.db)
  r.db.exec(`UPDATE suppliers SET name='Changed'; UPDATE product_variants SET cost_minor=999;
    UPDATE products SET name_en='Other';
    INSERT INTO users(id,role_id,username,display_name,password_hash)
      SELECT 2,id,'manager','Manager','hash' FROM roles WHERE code='manager'`)
  r.state.user={id:2,role:'manager'}
  const receipt=ok(r.post(input))
  assert.equal(receipt.pendingMinor,300)
  assert.equal(receipt.balanceMinor,-300)
  assert.deepEqual(receipt.refundIds,[])
  const updated=ledger(r.db)
  assert.deepEqual(updated[0],original[0])
  assert.deepEqual(updated[1].slice(0,2),original[1])
  assert.deepEqual(updated[2],original[2])
  assert.deepEqual(updated[3].slice(0,3),original[3])
  assert.equal(updated[6][0].balance_minor,-300)
  for(const [i,row] of updated[1].slice(2).entries()){
    const src=original[1][i],m=updated[3][i+3]
    for(const k of ['purchase_id','sku','item_name','unit_code','unit_cost_minor','variant_id']) assert.equal(row[k],src[k])
    assert.equal(row.original_item_id,src.id)
    assert.equal(row.id,receipt.returnItemIds[i])
    assert.equal(row.movement_id,receipt.movementIds[i])
    assert.equal(m.id,row.movement_id)
    assert.deepEqual([m.user_id,m.notes,m.movement_type,m.quantity_change_scaled],[2,'مقاس خاطئ','supplier_return',-src.quantity_scaled])
  }
  const d=read(r)
  assert.equal(d.supplierName,'نور')
  assert.deepEqual(d.lines.map(l=>l.stockScaled),[0,375])
  assert.equal(d.eligibility,'FULLY_RETURNED')
  unchanged(r,input,'INVALID_RETURN')
})
test('fractional return, zero-credit replay and full remainder conserve totals',t=>{
  const r=shop(t)
  post(r,[part(528)])
  const tiny=prepare(r,partial(pick(2,1)))
  assert.equal(ok(r.post(tiny)).pendingMinor,0)
  unchanged(r,tiny,'STALE_RECORD')
  for(const n of [416,333,500]) ok(r.post(prepare(r,partial(pick(2,n)))))
  assert.equal(read(r).pendingRefundMinor,358)
  assert.equal(ok(r.post(prepare(r))).pendingMinor,528)
  assert.equal(read(r).netMinor,0)
  assert.deepEqual(r.db.prepare('PRAGMA foreign_key_check').all(),[])
})
test('reason is mandatory and bounded, actor and receipt injection are rejected',t=>{
  const r=shop(t);post(r)
  const input=prepare(r)
  for(const reason of [null,1,'',' ','\n','\u200b','\u0301','x'.repeat(501),'wrong\nsize'])
    unchanged(r,{...input,reason},'INVALID_REASON')
  unchanged(r,{...input,employeeId:2},'INVALID_INPUT')
  unchanged(r,{...input,refunds:[part(1)]},'INVALID_PAYMENT')
  let called=false
  unchanged(r,{...input,get reason(){called=true;return 'bad'}},'INVALID_INPUT')
  assert.equal(called,false)
})
test('stale amounts and forged individual allocations cannot be posted',t=>{
  const r=shop(t);post(r)
  const input=prepare(r)
  for(const [obj,k] of [[input.expected,'creditMinor'],[input.expected.lines[0],'discountMinor']]){
    obj[k]++
    unchanged(r,input,'STALE_RECORD')
    obj[k]--
  }
  r.db.exec("INSERT INTO supplier_payments(purchase_id,user_id,direction,method,amount_minor) VALUES(1,1,'payment','cash',50)")
  unchanged(r,input,'STALE_RECORD')
})
test('stock consumed after quote blocks all lines, even when the first is available',t=>{
  const r=shop(t);post(r)
  const input=prepare(r)
  r.db.exec("INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled,notes) VALUES(2,1,'adjustment',-1,'Count')")
  unchanged(r,input,'INSUFFICIENT_STOCK')
  ok(r.post(prepare(r,one)))
})
test('duplicate selections and excessive quantities never change stock',t=>{
  const r=shop(t);post(r)
  const input=prepare(r)
  unchanged(r,{...input,...partial(pick(1,1),pick(1,1))},'INVALID_RETURN')
  unchanged(r,{...input,...partial(pick(1,3))},'INVALID_QUANTITY')
})
for(const table of ['stock_movements','purchase_items'])test('rollback after second insert into '+table,t=>{
  const r=shop(t);post(r)
  const input=prepare(r)
  r.db.exec(`CREATE TEMP TRIGGER broken AFTER INSERT ON ${table} WHEN NEW.variant_id=2
    BEGIN SELECT RAISE(FAIL,'internal details'); END`)
  unchanged(r,input,'FAILED')
  r.db.exec('DROP TRIGGER broken')
  ok(r.post(input))
})
test('deferred foreign key failure rolls back at commit and allows retry',t=>{
  const r=shop(t);post(r)
  const input=prepare(r)
  r.db.exec(`CREATE TABLE broken(id INTEGER REFERENCES purchases(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TEMP TRIGGER late AFTER INSERT ON purchase_items BEGIN INSERT INTO broken VALUES(-1); END`)
  unchanged(r,input,'FAILED')
  r.db.exec('DROP TRIGGER late')
  ok(r.post(input))
})
test('revoked permission at commit aborts the entire return',t=>{
  const r=shop(t);post(r)
  const input=prepare(r)
  r.db.function('revoke_access',()=>{r.state.user.role='cashier';return 1})
  r.db.exec('CREATE TEMP TRIGGER revoke_staff AFTER INSERT ON purchase_items BEGIN SELECT revoke_access(); END')
  unchanged(r,input,'FORBIDDEN')
  unchanged(r,input,'FORBIDDEN')
})
test('two writers cannot spend the same partial quote and caller transactions survive',t=>{
  const dir=mkdtempSync(join(tmpdir(),'aura-post-return-')),file=join(dir,'shop.db')
  const cleanup=[]
  try{
    const r=shop({after:fn=>cleanup.push(fn)},file)
    post(r)
    const db=new DatabaseSync(file)
    cleanup.push(()=>db.close())
    db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0')
    const second=createPurchaseReturnRepository(db,r.perms)
    const a=prepare(r,one),b=prepare(second,one)
    r.db.exec('BEGIN IMMEDIATE')
    fail(r.post(a),'BUSY')
    assert.ok(r.db.isTransaction)
    fail(second.post(b),'BUSY')
    r.db.exec('ROLLBACK')
    ok(r.post(a))
    fail(second.post(b),'STALE_RECORD')
    assert.equal(read(r).lines[0].stockScaled,1)
    ok(second.post(prepare(second,one)))
    assert.equal(read(r).lines[0].stockScaled,0)
  }finally{
    for(const close of cleanup.reverse()) close()
    rmSync(dir,{recursive:true,force:true,maxRetries:8,retryDelay:100})
  }
})
