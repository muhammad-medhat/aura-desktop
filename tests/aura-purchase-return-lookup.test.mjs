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
import { createSupplierService } from '../src/main/services/supplierService.ts'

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
const key={purchaseId:1}
const detail=r=>ok(r.lookup(key))
test('internal number, supplier-scoped number and archived historical snapshots',t=>{
  const r=shop(t)
  const p=post(r,[part(528)])
  const svc=createSupplierService(r.db,r.perms)
  ok(svc.setSupplierActive({expected:ok(svc.getSupplier(1)),active:false}))
  r.db.exec("UPDATE suppliers SET name='Modern' WHERE id=1; UPDATE products SET name_en='New'; UPDATE product_variants SET cost_minor=2")
  fail(r.lookup({supplierId:2,supplierInvoiceNo:'A1'}),'NOT_FOUND')
  r.draft.supplierId=2
  post(r)
  const d=detail(r)
  assert.deepEqual(ok(r.lookup({invoiceNo:p.invoiceNo.toLowerCase()})),d)
  assert.deepEqual(ok(r.lookup({supplierId:1,supplierInvoiceNo:'a1'})),d)
  assert.equal(ok(r.lookup({supplierId:2,supplierInvoiceNo:'A1'})).purchaseId,2)
  assert.equal(d.supplierActive,false)
  assert.equal(d.supplierName,'نور')
  assert.deepEqual(d.lines.map(l=>[l.itemName,l.unitCostMinor]),[['Ring',100],['شريط / Blue',302]])
  assert.equal(d.eligibility,'FULL')
  assert.equal('phone' in d,false)
})
test('literal invoice-only search, supplier filter and scoped cursors',t=>{
  const r=shop(t)
  r.draft.supplierInvoiceNo='A_%'
  post(r)
  r.draft.supplierId=2
  post(r)
  const first=ok(r.search({search:'a_%',limit:1}))
  assert.equal(first.items[0].purchaseId,2)
  assert.equal(ok(r.search({search:'a_%',limit:1,cursor:first.nextCursor})).items[0].purchaseId,1)
  fail(r.search({search:'a_%',supplierId:2,cursor:first.nextCursor}))
  fail(r.listPurchases({search:'a_%',cursor:first.nextCursor}))
  assert.equal(ok(r.search({supplierId:1,search:'pur-000'})).items.length,1)
  assert.deepEqual(ok(r.search({search:'Delta'})).items,[])
})
test('reject malformed selectors and preserve caller transactions',t=>{
  const r=shop(t)
  for(const bad of [{},null,{invoiceNo:' '},{supplierInvoiceNo:'A1'},{...key,supplierId:2},{purchaseId:0}]) fail(r.lookup(bad))
  for(const bad of [{},{search:' '},{search:'A',supplierId:-1},{search:'A',limit:101}]) fail(r.search(bad))
  fail(r.lookup(key),'NOT_FOUND')
  r.db.exec('BEGIN')
  fail(r.lookup(key),'BUSY')
  assert.ok(r.db.isTransaction)
  r.db.exec('ROLLBACK')
})
test('previous returns and receipts reconcile to a pending refund',t=>{
  const r=shop(t)
  post(r,[part(528)])
  returnRing(r.db)
  refund(r.db,30)
  const d=detail(r),l=d.lines[0]
  assert.deepEqual([l.returnedQuantityScaled,l.remainingQuantityScaled,l.remainingMinor],[1,1,85])
  assert.deepEqual([d.pendingRefundMinor,d.outstandingMinor,d.netMinor],[55,0,443])
  assert.equal(d.eligibility,'FULL')
})
test('stock limits do not overwrite outstanding fractional invoice quantities',t=>{
  const r=shop(t)
  post(r)
  r.db.exec(`INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled,notes)
    VALUES(1,1,'adjustment',-2,'count'),(2,1,'adjustment',-450,'count')`)
  const d=detail(r)
  assert.equal(d.eligibility,'PARTIAL')
  assert.equal(d.outstandingMinor,528)
  assert.deepEqual(d.lines.map(l=>[l.remainingQuantityScaled,l.maxReturnQuantityScaled]),[[2,0],[1250,800]])
  r.db.exec("INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled,notes) VALUES(2,1,'adjustment',-800,'count')")
  assert.equal(detail(r).eligibility,'NO_STOCK')
})
test('fractional partial then full return retains refund eligibility after stock reaches zero',t=>{
  const r=shop(t)
  post(r,[part(528)])
  returnRing(r.db);returnRing(r.db)
  function ribbon(q){
    r.db.prepare("INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled) VALUES(2,1,'supplier_return',?)").run(-q)
    r.db.prepare(`INSERT INTO purchase_items(purchase_id,variant_id,movement_id,original_item_id,sku,item_name,unit_code,
      quantity_scaled,unit_cost_minor,gross_minor,discount_minor)
      SELECT 1,2,last_insert_rowid(),2,sku,item_name,unit_code,?,302,189,10 FROM purchase_items WHERE id=2`).run(q)
  }
  ribbon(625)
  assert.equal(detail(r).lines[1].remainingQuantityScaled,625)
  ribbon(625)
  const d=detail(r)
  assert.deepEqual([d.eligibility,d.pendingRefundMinor,d.netMinor],['FULLY_RETURNED',528,0])
})
test('cashier access is denied before financial reads',t=>{
  const r=shop(t)
  post(r)
  r.state.user.role='cashier'
  fail(r.lookup(key),'FORBIDDEN')
  fail(r.search({search:'A1'}),'FORBIDDEN')
})
for(const [label,sql] of [
  ['wrong movement',"DROP TRIGGER stock_no_update; UPDATE stock_movements SET quantity_change_scaled=-2 WHERE movement_type='supplier_return'"],
  ['altered discount',"DROP TRIGGER purchase_items_no_update; UPDATE purchase_items SET discount_minor=1 WHERE original_item_id=1"],
  ['excess refund',"DROP TRIGGER supplier_payments_no_update; UPDATE supplier_payments SET amount_minor=86 WHERE direction='refund'"],
  ['wrong invoice',"DROP TRIGGER purchase_items_no_update; UPDATE purchase_items SET purchase_id=2 WHERE original_item_id=1"]
]) test('fail closed on '+label,t=>{
  const r=shop(t)
  post(r,[part(528)])
  returnRing(r.db)
  refund(r.db,30)
  r.draft.supplierInvoiceNo='A2'
  post(r)
  r.db.exec(sql)
  fail(r.lookup(key),'FAILED')
  fail(r.search({search:'A1'}),'FAILED')
  assert.equal(r.db.isTransaction,false)
})
