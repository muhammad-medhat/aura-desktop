import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { runMigrations } from '../src/main/database/migrate.ts'
import { createPolicy } from '../src/main/editionPolicy.ts'
import { createPermissionService } from '../src/main/services/permissionService.ts'
import { createPurchaseRepository } from "../src/main/database/purchaseRepository.ts"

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
const ids=(r,filter)=>ok(r.listPurchases(filter)).items.map(p=>p.purchaseId)
test('exact internal and supplier-scoped invoice lookup preserves archived names and cost snapshots',t=>{
  const r=shop(t),p=post(r,[part(528)])
  const supplier=createSupplierService(r.db,r.perms)
  ok(supplier.setSupplierActive({expected:ok(supplier.getSupplier(1)),active:false}))
  r.db.exec("UPDATE suppliers SET name='Modern Trade' WHERE id=1; UPDATE products SET name_en='New'; UPDATE product_variants SET cost_minor=10")
  r.draft.supplierId=2
  post(r)
  const detail=ok(r.getPurchase({purchaseId:1}))
  assert.deepEqual(detail,ok(r.getPurchase({invoiceNo:p.invoiceNo.toLowerCase()})))
  assert.deepEqual(detail,ok(r.getPurchase({supplierId:1,supplierInvoiceNo:'a1'})))
  assert.equal(ok(r.getPurchase({supplierId:2,supplierInvoiceNo:'A1'})).purchaseId,2)
  assert.equal(detail.supplierName,'نور')
  assert.deepEqual(detail.lines.map(l=>[l.itemName,l.unitCostMinor,l.quantityScaled]),[['Ring',100,2],['شريط / Blue',302,1250]])
  assert.deepEqual(ids(r,{search:'modern'}),[1])
  assert.deepEqual(ids(r,{search:'نُــور'}),[1])
  assert.deepEqual(ids(r,{search:'pur-000002'}),[2])
  assert.deepEqual(ids(r,{search:'A1',supplierId:1}),[1])
  assert.equal('phone' in detail,false)
})
test('literal searches, empty pages and missing records',t=>{
  const r=shop(t)
  assert.deepEqual(ok(r.listPurchases()),{items:[],more:false,nextCursor:null})
  fail(r.getPurchase({purchaseId:1}),'NOT_FOUND')
  fail(r.listPurchasePayments({purchaseId:1}),'NOT_FOUND')
  r.draft.supplierInvoiceNo='PO_15%'
  post(r)
  r.draft.supplierInvoiceNo=null
  post(r)
  for(const search of ['_','%','po_15'])assert.deepEqual(ids(r,{search}),[1])
  assert.deepEqual(ids(r,{search:"' OR 1=1 --"}),[])
  assert.deepEqual(ok(r.listPurchasePayments({purchaseId:1})).items,[])
})
test('partial and full returns reconcile separate discounts, payments, refunds, amounts and quantities',t=>{
  const r=shop(t)
  post(r,[part(200),part(328,'wallet','W1')])
  returnRing(r.db)
  refund(r.db,30)
  const d=ok(r.getPurchase({purchaseId:1}))
  assert.deepEqual([d.grossMinor,d.discountMinor,d.purchasedMinor,d.returnedMinor,d.netMinor],[578,50,528,85,443])
  assert.deepEqual([d.sentMinor,d.refundedMinor,d.paidMinor,d.balanceMinor],[528,30,498,-55])
  assert.deepEqual([d.returnCount,d.paymentCount,d.refundCount],[1,2,1])
  assert.equal(d.lines[0].remainingQuantityScaled,1)
  assert.equal(d.lines[1].remainingQuantityScaled,1250)
  returnRing(r.db)
  const after=ok(r.getPurchase({purchaseId:1}))
  assert.equal(after.lines[0].returnedMinor,170)
  assert.equal(after.lines[0].remainingQuantityScaled,0)
  assert.equal(after.lines[0].returnedQuantityScaled,2)
  const entries=ok(r.listPurchasePayments({purchaseId:1})).items
  assert.deepEqual(entries.map(x=>[x.direction,x.method,x.amountMinor,x.reference,x.employeeId]),[
    ['refund','cash',30,null,1],['payment','wallet',328,'W1',1],['payment','cash',200,null,1]])
  assert.equal(ok(r.listPurchasePayments({purchaseId:1,direction:'refund'})).items.length,1)
  const summary=ok(r.listPurchases()).items[0]
  const {lines,...totals}=after
  assert.deepEqual(summary,totals)
})
test('outstanding, settled, open and refund due work per invoice when signed account is zero',t=>{
  const r=shop(t)
  post(r,[part(528)]);returnRing(r.db)
  r.draft.supplierInvoiceNo='B';post(r,[part(443)])
  r.draft.supplierInvoiceNo='C';post(r,[part(528)])
  assert.equal(r.db.prepare('SELECT balance_minor b FROM supplier_balances WHERE supplier_id=1').get().b,0)
  assert.deepEqual(ids(r,{balance:'outstanding'}),[2])
  assert.deepEqual(ids(r,{balance:'settled'}),[3])
  assert.deepEqual(ids(r,{balance:'refundDue'}),[1])
  assert.deepEqual(ids(r,{balance:'open'}),[2,1])
})
test('inclusive UTC purchase dates are independent from payment dates',t=>{
  const r=shop(t)
  for(const [i,stamp] of ['2024-02-28 23:59:59','2024-02-29 00:00:00','2024-02-29 23:59:59','2024-03-01 00:00:00'].entries()){
    r.db.prepare(`INSERT INTO purchases(invoice_no,supplier_id,supplier_name,user_id,created_at)
      VALUES(?,1,'نور',1,?)`).run('P'+i,stamp)
    r.db.exec(`INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled) VALUES(1,1,'purchase',1);
      INSERT INTO purchase_items(purchase_id,variant_id,movement_id,sku,item_name,unit_code,quantity_scaled,unit_cost_minor,gross_minor)
      VALUES(${i+1},1,last_insert_rowid(),'R','Ring','pcs',1,100,100)`)
    r.db.prepare("INSERT INTO supplier_payments(purchase_id,user_id,direction,method,amount_minor,created_at) VALUES(1,1,'payment','card',1,?)").run(stamp)
  }
  const filter={from:'2024-02-29',to:'2024-02-29'}
  assert.deepEqual(ids(r,filter),[3,2])
  assert.deepEqual(ok(r.listPurchasePayments({...filter,purchaseId:1})).items.map(x=>x.id),[3,2])
})
test('exclusive invoice and payment cursors skip newer inserts and reject changed scope',t=>{
  const r=shop(t)
  r.draft.supplierInvoiceNo=null
  post(r,[part(1),part(2),part(3)]);post(r);post(r)
  const a=ok(r.listPurchases({limit:2}))
  assert.ok(a.more)
  const b=ok(r.listPurchasePayments({purchaseId:1,limit:2}))
  assert.deepEqual(b.items.map(x=>x.amountMinor),[3,2])
  post(r)
  ok(r.payPurchase({purchaseId:1,expectedBalanceMinor:522,payments:[part(4)]}))
  assert.deepEqual(ids(r,{cursor:a.nextCursor}),[1])
  const end=ok(r.listPurchasePayments({purchaseId:1,cursor:b.nextCursor}))
  assert.deepEqual(end.items.map(x=>x.amountMinor),[1])
  assert.equal(end.nextCursor,null)
  fail(r.listPurchases({supplierId:1,cursor:a.nextCursor}))
  fail(r.listPurchasePayments({purchaseId:2,cursor:b.nextCursor}))
  fail(r.listPurchases({cursor:b.nextCursor}))
})
test('invalid dates, forged selectors, extra arguments, accessors and proxies fail safely',t=>{
  const r=shop(t)
  let called=false
  const trap=()=>{called=true;throw Error()}
  for(const filter of [{from:'2025-02-29'},{to:'2024-1-01'},{from:'2025-01-02',to:'2025-01-01'},
    {offset:1},{limit:0},{limit:101},{search:' '},{balance:'yes'},{supplierId:-1},{cursor:null},
    new Proxy({},{get:trap}),{get search(){return trap()}}])fail(r.listPurchases(filter))
  for(const key of [{},{invoiceNo:'X',purchaseId:1},{supplierInvoiceNo:'X'},{purchaseId:2**53},null])fail(r.getPurchase(key))
  fail(r.listPurchases({},{}));fail(r.listPurchasePayments({purchaseId:1,direction:'wrong'}))
  assert.equal(called,false)
})
test('role and edition checks, caller transactions, read-only execution and session changes',t=>{
  const r=shop(t)
  post(r,[part(100)])
  const before=r.db.prepare('SELECT total_changes() n').get().n
  const deny=repo=>{
    fail(repo.getPurchase({purchaseId:99}),'FORBIDDEN')
    fail(repo.listPurchases(),'FORBIDDEN')
    fail(repo.listPurchasePayments({purchaseId:1}),'FORBIDDEN')
  }
  deny(createPurchaseRepository(r.db,createPermissionService(r.auth,createPolicy(true))))
  r.state.status='locked';deny(r);r.state.status='authenticated'
  const changed=createPurchaseRepository(r.db,{requirePermission(key){
    if(key==='purchases.manage')r.state.user={...r.state.user}
    return r.perms.requirePermission(key)
  }})
  deny(changed)
  r.db.exec('BEGIN')
  fail(r.listPurchases(),'BUSY')
  assert.ok(r.db.isTransaction);r.db.exec('ROLLBACK')
  ok(r.getPurchase({purchaseId:1}));ok(r.listPurchases());ok(r.listPurchasePayments({purchaseId:1}))
  assert.equal(r.db.prepare('SELECT total_changes() n').get().n,before)
})
for(const [name,sql] of [
  ['missing balance','CREATE TEMP VIEW purchase_balances AS SELECT * FROM main.purchase_balances WHERE 0'],
  ['incorrect paid amount','CREATE TEMP VIEW purchase_balances AS SELECT purchase_id,supplier_id,invoice_no,net_minor,paid_minor+1 paid_minor,balance_minor FROM main.purchase_balances'],
  ['stock mismatch','DROP TRIGGER stock_no_update; UPDATE stock_movements SET quantity_change_scaled=10 WHERE id=1'],
  ['wrong gross','DROP TRIGGER purchase_items_no_update; UPDATE purchase_items SET gross_minor=gross_minor+1 WHERE id=1'],
  ['invalid return snapshot',"DROP TRIGGER purchase_items_no_update; UPDATE purchase_items SET sku='Other' WHERE original_item_id=1"]
]) test('fail closed on '+name,t=>{
  const r=shop(t)
  post(r,[part(50)])
  returnRing(r.db)
  r.db.exec(sql)
  fail(r.getPurchase({purchaseId:1}),'FAILED')
  fail(r.listPurchases(),'FAILED')
  fail(r.listPurchases({balance:'outstanding'}),'FAILED')
  fail(r.listPurchasePayments({purchaseId:1}),'FAILED')
  assert.equal(r.db.isTransaction,false)
})

test('an inconsistent signed balance cannot hide an outstanding invoice from its filter',t=>{
  const r=shop(t)
  post(r,[part(25)])
  r.db.exec(`CREATE TEMP VIEW purchase_balances AS SELECT purchase_id,supplier_id,invoice_no,
    net_minor,paid_minor,0 balance_minor FROM main.purchase_balances`)
  fail(r.listPurchases({balance:'outstanding'}),'FAILED')
})
