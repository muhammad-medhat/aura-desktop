import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { runMigrations } from '../src/main/database/migrate.ts'
import { createPolicy } from '../src/main/editionPolicy.ts'
import { createPermissionService } from '../src/main/services/permissionService.ts'
import { createPurchaseRepository } from "../src/main/database/purchaseRepository.ts"

function shop(t){
  const db=new DatabaseSync(':memory:')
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
function fail(result,code='INVALID_INPUT'){assert.deepEqual(result,{ok:false,code})}
function line(variantId,unitCostMinor,quantity='1',discountMinor=0){
  return {variantId,quantity,unitCostMinor,discountMinor}
}
test('negotiated cost, fractional rounding and both discounts produce an exact read-only quote',t=>{
  const {db,draft,quotePurchase}=shop(t)
  const original=structuredClone(draft)
  const changes=()=>db.prepare('SELECT total_changes() n').get().n
  const before=changes()
  const quote=ok(quotePurchase(draft))
  assert.deepEqual(quote,{supplierId:1,supplierName:'نور',supplierInvoiceNo:'A1',
    grossMinor:578,discountMinor:50,totalMinor:528,lines:[
      {variantId:1,sku:'R',itemName:'Ring',unitCode:'pcs',decimalPlaces:0,quantityScaled:2,
        unitCostMinor:100,grossMinor:200,discountMinor:30,totalMinor:170},
      {variantId:2,sku:'B',itemName:'شريط / Blue',unitCode:'m',decimalPlaces:3,quantityScaled:1250,
        unitCostMinor:302,grossMinor:378,discountMinor:20,totalMinor:358}]})
  assert.equal(changes(),before)
  assert.deepEqual(draft,original)
  db.exec('UPDATE product_variants SET cost_minor=900,price_minor=990')
  assert.deepEqual(ok(quotePurchase(draft)),quote)
})
test('round each line half up before summing, even for sub-minor amounts',t=>{
  const {draft,quotePurchase}=shop(t)
  draft.discountMinor=0
  for(const [qty,expected] of [['0.499',0],['٠٫٥٠٠',1],['۰٫۵۰۱',1],['1.500',2]]){
    draft.lines=[line(2,1,qty),line(3,1,qty)]
    assert.equal(ok(quotePurchase(draft)).totalMinor,expected*2)
  }
})
test('equal remainders use variant ID and preserve display order',t=>{
  const {draft,quotePurchase}=shop(t)
  draft.discountMinor=2
  draft.lines=[line(3,1),line(2,1),line(1,1)]
  const first=ok(quotePurchase(draft))
  assert.deepEqual(first.lines.map(l=>[l.variantId,l.discountMinor]),[[3,0],[2,1],[1,1]])
  draft.lines.reverse()
  assert.deepEqual(ok(quotePurchase(draft)).lines,first.lines.reverse())
})
test('zero-cost and fully discounted rows receive no invoice share',t=>{
  const {draft,quotePurchase}=shop(t)
  draft.lines=[line(1,0),line(2,100,'1',100),line(3,15)]
  draft.discountMinor=15
  assert.deepEqual(ok(quotePurchase(draft)).lines.map(l=>l.discountMinor),[0,100,15])
  draft.lines.pop()
  draft.discountMinor=0
  assert.equal(ok(quotePurchase(draft)).totalMinor,0)
  draft.discountMinor=1
  fail(quotePurchase(draft),'INVALID_DISCOUNT')
})
test('reject excessive discounts, unsafe inputs and forged prices or totals',t=>{
  const {draft,quotePurchase}=shop(t)
  for(const discountMinor of [-1,1.1,'10',2**53,559]){
    fail(quotePurchase({...draft,discountMinor}),'INVALID_DISCOUNT')
  }
  fail(quotePurchase({...draft,lines:[line(2,1,'0.499',1)]}),'INVALID_DISCOUNT')
  for(const cost of [-1,'50',1.5,2**53,NaN,Infinity]){
    fail(quotePurchase({...draft,lines:[line(1,cost)]}))
  }
  fail(quotePurchase({...draft,totalMinor:1}))
  fail(quotePurchase({...draft,lines:[{...line(1,10),priceMinor:0}]}))
  fail(quotePurchase(draft,{}))
})
test('SQLite numerator, future return product and aggregate bounds are checked before discounts',t=>{
  const {draft,quotePurchase}=shop(t)
  const max=Number.MAX_SAFE_INTEGER
  draft.discountMinor=0
  draft.lines=[line(1,max)]
  assert.equal(ok(quotePurchase(draft)).grossMinor,max)
  for(const lines of [[line(2,max,'1.025')],[line(1,1,'3037000500')],
                      [line(1,max,'1',max),line(2,1)]]){
    fail(quotePurchase({...draft,lines}),'AMOUNT_OVERFLOW')
  }
})
test('large proportional weights retain precision beyond floating-point multiplication',t=>{
  const {draft,quotePurchase}=shop(t)
  draft.lines=[line(1,4000000000000001),line(2,4000000000000)]
  draft.discountMinor=4004000000000000
  const q=ok(quotePurchase(draft))
  assert.equal(q.totalMinor,1)
  assert.deepEqual(q.lines.map(l=>l.totalMinor),[1,0])
})
test('exhaustive small invoice allocations match exact quotas and conserve every minor unit',t=>{
  const {draft,quotePurchase}=shop(t)
  for(let a=0;a<=6;a++)for(let b=0;b<=6;b++)for(let d=0;d<=a+b;d++){
    const q=ok(quotePurchase({...draft,lines:[line(1,a+1,'1',1),line(2,b)],discountMinor:d}))
    const left=a+b===0?0:Math.floor((2*a*d+a+b)/(2*(a+b)))
    assert.deepEqual(q.lines.map(l=>l.discountMinor),[1+left,d-left])
    assert.equal(q.totalMinor,a+b-d)
    assert.equal(q.grossMinor,q.totalMinor+q.discountMinor)
    assert.equal(q.lines.reduce((n,l)=>n+l.totalMinor,0),q.totalMinor)
  }
})
test('SQLite accepts quoted gross and combined discounts and reconciles purchase balance',t=>{
  const {db,draft,quotePurchase}=shop(t)
  const q=ok(quotePurchase(draft))
  db.exec('BEGIN IMMEDIATE')
  try {
    db.prepare("INSERT INTO purchases(invoice_no,supplier_id,supplier_name,user_id) VALUES('P',?,?,1)")
      .run(q.supplierId,q.supplierName)
    for(const l of q.lines){
      const m=db.prepare("INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled) VALUES(?,1,'purchase',?)")
        .run(l.variantId,l.quantityScaled).lastInsertRowid
      const row=db.prepare(`INSERT INTO purchase_items(purchase_id,variant_id,movement_id,sku,item_name,
        unit_code,quantity_scaled,unit_cost_minor,gross_minor,discount_minor)
        VALUES(1,?,?,?,?,?,?,?,?,?) RETURNING total_minor`).get(l.variantId,m,l.sku,l.itemName,
          l.unitCode,l.quantityScaled,l.unitCostMinor,l.grossMinor,l.discountMinor)
      assert.equal(row.total_minor,l.totalMinor)
    }
    assert.equal(db.prepare('SELECT balance_minor FROM purchase_balances').get().balance_minor,q.totalMinor)
  }finally{db.exec('ROLLBACK')}
})
test('quotes recheck draft, live supplier, sessions and transaction ownership',t=>{
  const {db,draft,state,quotePurchase}=shop(t)
  fail(quotePurchase({...draft,lines:[line(1,1),line(1,1)]}),'DUPLICATE_VARIANT')
  fail(quotePurchase({...draft,lines:[line(1,1,'1.5')]}),'INVALID_QUANTITY')
  db.exec('BEGIN')
  fail(quotePurchase(draft),'BUSY')
  assert.ok(db.isTransaction)
  db.exec('ROLLBACK; UPDATE suppliers SET is_active=0')
  fail(quotePurchase(draft),'INACTIVE')
  state.status='locked'
  fail(quotePurchase(draft),'FORBIDDEN')
})
