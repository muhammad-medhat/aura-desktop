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
function returnRing(db){
  db.exec(`INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled) VALUES(1,1,'supplier_return',-1);
    INSERT INTO purchase_items(purchase_id,variant_id,movement_id,original_item_id,sku,item_name,unit_code,
      quantity_scaled,unit_cost_minor,gross_minor,discount_minor) VALUES(1,1,last_insert_rowid(),1,'R','Ring','pcs',1,100,100,15)`)
}
function refund(db,n){
  db.prepare("INSERT INTO supplier_payments(purchase_id,user_id,direction,method,amount_minor) VALUES(1,1,'refund','cash',?)").run(n)
}

const full={purchaseId:1,selection:{mode:'full'}}
const pick=(itemId,quantityScaled)=>({itemId,quantityScaled})
const partial=(...lines)=>({purchaseId:1,selection:{mode:'partial',lines}})
const one=partial(pick(1,1))
const read=r=>ok(r.lookup({purchaseId:1}))

// Use SQLite's original cumulative rounding trigger as an independent check.
// This test-only fixture records quoted lines to exercise subsequent quotes.
function apply(db,q){
  const move=db.prepare(`INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled)
    SELECT variant_id,1,'supplier_return',? FROM purchase_items WHERE id=?`)
  const insert=db.prepare(`INSERT INTO purchase_items(purchase_id,variant_id,movement_id,original_item_id,
    sku,item_name,unit_code,quantity_scaled,unit_cost_minor,gross_minor,discount_minor)
    SELECT purchase_id,variant_id,?,id,sku,item_name,unit_code,?,unit_cost_minor,?,?
    FROM purchase_items WHERE id=? AND original_item_id IS NULL`)
  for(const l of q.lines){
    const movement=move.run(-l.quantityScaled,l.itemId)
    assert.equal(insert.run(movement.lastInsertRowid,l.quantityScaled,l.grossMinor,l.discountMinor,l.itemId).changes,1)
  }
}

test('full quote allocates invoice and line discounts without writes',t=>{
  const r=shop(t)
  post(r,[part(300)])
  const before=read(r),changes=()=>r.db.prepare('SELECT total_changes() n').get().n,n=changes()
  const q=ok(r.quote(full))
  assert.deepEqual([q.grossMinor,q.discountMinor,q.creditMinor,q.remainingMinor],[578,50,528,0])
  assert.deepEqual([q.balanceBefore,q.debtReductionMinor,q.newRefundMinor,q.pendingMinor,q.balanceAfter],
    [228,228,300,300,-300])
  assert.deepEqual(q.lines.map(l=>[l.grossMinor,l.discountMinor,l.netMinor]),[[200,30,170],[378,20,358]])
  assert.equal(changes(),n)
  assert.deepEqual(read(r),before)
})
test('unpaid invoice reduces only debt and output uses original item order',t=>{
  const r=shop(t)
  post(r)
  const q=ok(r.quote(partial(pick(2,625),pick(1,1))))
  assert.deepEqual(q.lines.map(l=>[l.itemId,l.remainingQuantityScaled,l.remainingMinor]),[[1,1,85],[2,625,179]])
  assert.deepEqual([q.creditMinor,q.debtReductionMinor,q.remainingMinor,q.pendingMinor],[264,264,264,0])
})
test('new entitlement excludes earlier pending and collected amounts',t=>{
  const r=shop(t)
  post(r,[part(528)])
  returnRing(r.db)
  refund(r.db,30)
  const q=ok(r.quote(one))
  assert.deepEqual([q.balanceBefore,q.debtReductionMinor,q.newRefundMinor,q.pendingMinor],[-55,0,85,140])
  assert.equal(q.lines[0].previousScaled,1)
})
test('fractional returns conserve every minor unit, including zero-credit slices',t=>{
  const r=shop(t)
  post(r,[part(528)])
  let gross=0,discount=0,net=0
  for(const n of [1,416,333,500]){
    const q=ok(r.quote(partial(pick(2,n))))
    if(n===1) assert.equal(q.creditMinor,0)
    apply(r.db,q)
    gross+=q.grossMinor;discount+=q.discountMinor;net+=q.creditMinor
    assert.equal(read(r).netMinor,q.remainingMinor)
  }
  assert.deepEqual([gross,discount,net],[378,20,358])
  const rest=ok(r.quote(full))
  assert.equal(rest.creditMinor,170)
  assert.equal(rest.lines.length,1)
  apply(r.db,rest)
  fail(r.quote(full),'INVALID_RETURN')
  fail(r.quote(one),'INVALID_QUANTITY')
})
test('round net and discount independently at exact half ties',t=>{
  const r=shop(t)
  r.draft.discountMinor=0
  r.draft.lines=[{variantId:1,quantity:'2',unitCostMinor:2,discountMinor:1}]
  post(r)
  const a=ok(r.quote(one))
  assert.deepEqual([a.grossMinor,a.discountMinor,a.creditMinor],[3,1,2])
  apply(r.db,a)
  const b=ok(r.quote(full))
  assert.deepEqual([b.grossMinor,b.discountMinor,b.creditMinor],[1,0,1])
  apply(r.db,b)
})
test('full selection never silently caps stock or skips unavailable originals',t=>{
  const r=shop(t)
  post(r)
  r.db.exec("INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled,notes) VALUES(2,1,'adjustment',-1,'Count')")
  fail(r.quote(full),'INSUFFICIENT_STOCK')
  fail(r.quote(partial(pick(2,1250))),'INSUFFICIENT_STOCK')
  ok(r.quote(partial(pick(2,1249))))
})
test('reject duplicates, unrelated originals, prior return IDs and excess quantities',t=>{
  const r=shop(t)
  post(r);returnRing(r.db)
  r.draft.supplierInvoiceNo='A2'
  post(r)
  for(const picks of [[1,1],[3],[4],[999]]) fail(r.quote(partial(...picks.map(id=>pick(id,1)))),'INVALID_RETURN')
  for(const qty of [0,2,-1,1.5,NaN,Infinity,2**53,'1',null]) fail(r.quote(partial(pick(1,qty))),'INVALID_QUANTITY')
})
test('malformed selections, injected values and getters are rejected without evaluating them',t=>{
  const r=shop(t)
  post(r)
  let called=false
  for(const input of [null,{},partial(),partial(...Array(101).fill(pick(1,1))),{...full,creditMinor:1},
    {...full,selection:{mode:'full',lines:[]}},partial({...pick(1,1),netMinor:100}),
    {...full,selection:{get mode(){called=true;return 'full'}}},
    partial({itemId:1,get quantityScaled(){called=true;return 1}}),{...full,selection:{mode:'partial',lines:Array(1)}}])
    fail(r.quote(input))
  assert.equal(called,false)
})
test('missing invoice, caller transaction and unauthorized session fail safely',t=>{
  const r=shop(t)
  fail(r.quote(full),'NOT_FOUND')
  post(r)
  r.db.exec('BEGIN')
  fail(r.quote(full),'BUSY')
  assert.ok(r.db.isTransaction)
  r.db.exec('ROLLBACK')
  r.state.user.role='cashier'
  fail(r.quote(full),'FORBIDDEN')
})
test('invalid historical discount blocks quotation',t=>{
  const r=shop(t)
  post(r);returnRing(r.db)
  r.db.exec('DROP TRIGGER purchase_items_no_update; UPDATE purchase_items SET discount_minor=2 WHERE original_item_id=1')
  fail(r.quote(full),'FAILED')
})
test('partial credit can clear the invoice debt and create a smaller refund',t=>{
  const r=shop(t)
  post(r,[part(500)])
  const q=ok(r.quote(one))
  assert.deepEqual([q.debtReductionMinor,q.newRefundMinor,q.pendingMinor,q.balanceAfter],[28,57,57,-57])
})
test('large cumulative products retain exact minor units beyond safe floating point multiplication',t=>{
  const r=shop(t)
  r.draft.discountMinor=0
  r.draft.lines=[{variantId:1,quantity:'3',unitCostMinor:3000000000000000,discountMinor:1}]
  post(r)
  const q=ok(r.quote(partial(pick(1,2))))
  assert.equal(q.creditMinor,5999999999999999)
  apply(r.db,q)
  assert.equal(ok(r.quote(full)).creditMinor,3000000000000000)
})
