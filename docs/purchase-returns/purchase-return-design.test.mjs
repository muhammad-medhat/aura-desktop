import { readPurchase } from '../../src/main/database/purchaseHistory.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { runMigrations } from '../../src/main/database/migrate.ts'
import { createPolicy } from '../../src/main/editionPolicy.ts'
import { createPermissionService } from '../../src/main/services/permissionService.ts'
import { createPurchaseRepository } from "../../src/main/database/purchaseRepository.ts"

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
  return {db,auth,perms,state,draft,...createPurchaseRepository(db,perms)}
}
function ok(result){assert.equal(result.ok,true,JSON.stringify(result));return result.data}
import { quote } from './reference.mjs'

const full = {mode:'full'}
const partial = (itemId,quantityScaled) => ({mode:'partial',lines:[{itemId,quantityScaled}]})
const cash = amountMinor => ({method:'cash',amountMinor,reference:null})
function fixture(t,paid=300){
  const r=shop(t)
  const {draft}=r
  ok(r.postPurchase({draft,expected:ok(r.quotePurchase(draft)),payments:paid?[cash(paid)]:[]}))
  return r
}
const read=r=>r.db.isTransaction ? readPurchase(r.db,{purchaseId:1}) : ok(r.getPurchase({purchaseId:1}))
const stock=r=>new Map(r.db.prepare('SELECT variant_id,quantity_scaled FROM inventory_balances').all()
  .map(row=>[row.variant_id,row.quantity_scaled]))
const plan=(r,s)=>quote(read(r),s,stock(r))
const balance=r=>r.db.prepare('SELECT balance_minor FROM supplier_balances WHERE supplier_id=1').get().balance_minor

// Exercise actual SQLite constraints with trusted fixture data only.
function write(r,s,expected=plan(r,s),refunds=[]){
  const {db}=r
  db.exec('BEGIN IMMEDIATE')
  try {
    const q=plan(r,s)
    assert.deepEqual(q,expected,'stale quote')
    for(const l of q.lines){
      const movement=db.prepare(`INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled,notes)
        SELECT variant_id,1,'supplier_return',?,'Wrong size' FROM purchase_items WHERE id=?`)
        .run(-l.quantityScaled,l.itemId)
      db.prepare(`INSERT INTO purchase_items(purchase_id,variant_id,movement_id,original_item_id,sku,item_name,
        unit_code,quantity_scaled,unit_cost_minor,gross_minor,discount_minor)
        SELECT purchase_id,variant_id,?,id,sku,item_name,unit_code,?,unit_cost_minor,?,?
        FROM purchase_items WHERE id=? AND purchase_id=1 AND original_item_id IS NULL`)
        .run(movement.lastInsertRowid,l.quantityScaled,l.grossMinor,l.discountMinor,l.itemId)
    }
    for(const [method,amount] of refunds) receive(r,method,amount)
    const detail=read(r)
    assert.equal(detail.balanceMinor,q.balanceAfter+refunds.reduce((sum,p)=>sum+p[1],0))
    db.exec('COMMIT')
    return detail
  }catch(error){
    if(db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}
function receive(r,method,amount){
  r.db.prepare("INSERT INTO supplier_payments(purchase_id,user_id,direction,method,amount_minor) VALUES(1,1,'refund',?,?)")
    .run(method,amount)
}
test('partial credit reduces debt before any refund',t=>{
  const r=fixture(t)
  const q=plan(r,partial(1,1))
  assert.deepEqual([q.creditMinor,q.debtReductionMinor,q.pendingMinor],[85,85,0])
  write(r,partial(1,1))
  assert.equal(balance(r),143)
  assert.throws(()=>receive(r,'cash',1),/exceeds balance/)
})
test('full remainder crosses zero and permits later settlement',t=>{
  const r=fixture(t)
  write(r,partial(1,1))
  const q=plan(r,full)
  assert.deepEqual([q.creditMinor,q.debtReductionMinor,q.newRefundMinor],[443,143,300])
  write(r,full,q,[['cash',50],['card',100]])
  assert.equal(balance(r),-150)
  receive(r,'wallet',150)
  assert.equal(read(r).balanceMinor,0)
  assert.deepEqual([stock(r).get(1),stock(r).get(2)],[0,0])
  assert.throws(()=>plan(r,full),/nothing/)
})
test('fractional returns conserve net and discount with earlier refunds pending',t=>{
  const r=fixture(t,528)
  let net=0,discount=0
  for(const qty of [1,416,333,500]){
    const s=partial(2,qty),q=plan(r,s)
    net+=q.creditMinor
    discount+=q.lines[0].discountMinor
    assert.equal(q.newRefundMinor,q.creditMinor)
    assert.equal(q.pendingMinor,net)
    write(r,s)
  }
  assert.deepEqual([net,discount,stock(r).get(2)],[358,20,0])
})
test('unpaid purchase never creates a refund',t=>{
  const r=fixture(t,0)
  assert.equal(write(r,full).balanceMinor,0)
  assert.equal(read(r).refundedMinor,0)
})
test('reject unknown, repeated, exhausted and invalid original quantities',t=>{
  const r=fixture(t)
  write(r,partial(1,1))
  const s=partial(1,1)
  for(const bad of [partial(3,1),partial(999,1),partial(1,2),partial(1,0),partial(1,0.1),
    {...s,lines:s.lines.concat(s.lines)}]) assert.throws(()=>plan(r,bad))
  assert.equal(r.getPurchase({purchaseId:99}).code,'NOT_FOUND')
})
test('stale quote cannot repeat a partial credit',t=>{
  const r=fixture(t),s=partial(1,1),q=plan(r,s)
  write(r,s,q)
  assert.throws(()=>write(r,s,q),/stale quote/)
  assert.equal(stock(r).get(1),1)
})
test('stock consumed after quote blocks the entire return',t=>{
  const r=fixture(t),q=plan(r,full)
  r.db.exec("INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled,notes) VALUES(2,1,'adjustment',-1,'Count')")
  assert.throws(()=>write(r,full,q),/insufficient stock/)
  assert.equal(read(r).returnedMinor,0)
})
test('excess second refund rolls back stock, items and first refund',t=>{
  const r=fixture(t),original=read(r),before=stock(r)
  assert.throws(()=>write(r,full,plan(r,full),[['cash',250],['transfer',51]]),/exceeds balance/)
  assert.deepEqual(stock(r),before)
  assert.deepEqual(read(r),original)
  assert.equal(r.db.isTransaction,false)
  assert.deepEqual(r.db.prepare('PRAGMA foreign_key_check').all(),[])
})
