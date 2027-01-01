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
const prepare=(r,draft=full)=>({...draft,expected:ok(r.quote(draft)),reason:'  مقاس خاطئ  ',refunds:[]})
function fixture(t){
  const r=shop(t)
  post(r,[part(300)])
  ok(r.post({...prepare(r),refunds:[part(40),part(60,'card','C1')]}))
  r.db.exec(`INSERT INTO users(id,role_id,username,display_name,password_hash)
    SELECT 2,id,'manager','Manager','hash' FROM roles WHERE code='manager'`)
  r.state.user={id:2,role:'manager'}
  ok(r.receive({purchaseId:1,expectedPendingMinor:200,refunds:[part(70,'transfer','T2')]}))
  return r
}
const list=(r,f)=>ok(r.history(f)).items
const key=({kind,id})=>({kind,id})
test('returns preserve snapshot, original linkage, fractional units, reason and employee',t=>{
  const r=fixture(t)
  r.db.exec("UPDATE suppliers SET name='Renamed'; UPDATE product_variants SET cost_minor=1; UPDATE products SET name_ar='تغيير'")
  const items=list(r,{kind:'return'})
  assert.equal(items.length,2)
  const l=items.find(x=>x.originalItemId===2)
  assert.deepEqual([l.invoiceNo,l.supplierInvoiceNo,l.supplierId,l.supplierName],['PUR-000001','A1',1,'نور'])
  assert.deepEqual([l.quantityScaled,l.decimalPlaces,l.itemName,l.sku,l.unitCostMinor],[1250,3,'شريط / Blue','B',302])
  assert.deepEqual([l.grossMinor,l.discountMinor,l.totalMinor],[378,20,358])
  assert.deepEqual([l.employeeId,l.employeeName,l.reason],[1,'Owner','مقاس خاطئ'])
  assert.deepEqual(ok(r.detail(key(l))),l)
  for(const field of ['phone','address','password_hash','username'])assert.equal(field in l,false)
})
test('split receipts stay separate, exclude outgoing payments and show current pending amount',t=>{
  const r=fixture(t)
  const items=list(r,{kind:'refund'})
  assert.deepEqual(items.map(x=>[x.method,x.amountMinor,x.reference,x.employeeName]),
    [['transfer',70,'T2','Manager'],['card',60,'C1','Owner'],['cash',40,null,'Owner']])
  for(const x of list(r)){
    assert.deepEqual([x.invoiceReturnedMinor,x.invoiceRefundedMinor,x.invoiceBalanceMinor,x.invoicePendingMinor],[528,170,-130,130])
    assert.deepEqual(ok(r.detail(key(x))),x)
  }
  ok(r.receive({purchaseId:1,expectedPendingMinor:130,refunds:[part(130,'wallet')]}))
  assert.equal(ok(r.detail(key(items[0]))).invoicePendingMinor,0)
})
test('UTC dates select the movement or receipt itself including both endpoints',t=>{
  const r=fixture(t)
  r.db.exec(`DROP TRIGGER stock_no_update; DROP TRIGGER supplier_payments_no_update;
    UPDATE stock_movements SET created_at='2024-02-29 00:00:00' WHERE movement_type='supplier_return';
    UPDATE supplier_payments SET created_at=CASE id WHEN 2 THEN '2024-02-28 23:59:59'
      WHEN 3 THEN '2024-02-29 23:59:59' ELSE '2024-03-01 00:00:00' END WHERE direction='refund'`)
  assert.deepEqual(list(r,{from:'2024-02-29',to:'2024-02-29'}).map(key),
    [{kind:'refund',id:3},{kind:'return',id:4},{kind:'return',id:3}])
  assert.equal(list(r,{to:'2024-02-28'}).length,1)
  assert.equal(list(r,{from:'2024-03-01'}).length,1)
})
test('tied timestamps and overlapping ledger IDs paginate once each',t=>{
  const r=fixture(t)
  r.db.exec(`DROP TRIGGER stock_no_update; DROP TRIGGER supplier_payments_no_update;
    UPDATE stock_movements SET created_at='2025-01-01 12:00:00';
    UPDATE supplier_payments SET created_at='2025-01-01 12:00:00'`)
  let cursor
  const seen=[]
  for(let i=0;i<5;i++){
    const page=ok(r.history({limit:1,cursor}))
    seen.push(key(page.items[0]))
    assert.equal(page.more,i<4)
    cursor=page.nextCursor
  }
  assert.equal(cursor,null)
  assert.deepEqual(seen.map(x=>x.kind+x.id),['return4','return3','refund4','refund3','refund2'])
})
test('supplier, employee and invoice filters compose and cursors cannot cross filters',t=>{
  const r=fixture(t)
  assert.equal(list(r,{employeeId:2,supplierId:1,purchaseId:1}).length,1)
  assert.deepEqual(list(r,{supplierId:2}),[])
  assert.deepEqual(list(r,{purchaseId:99}),[])
  const cursor=ok(r.history({limit:1})).nextCursor
  for(const change of [{kind:'refund'},{employeeId:2},{supplierId:1},{purchaseId:1},{from:'2020-01-01'}])
    fail(r.history({...change,cursor}))
})
test('invalid filters, forged getters and malformed keys fail safely',t=>{
  const r=shop(t)
  let called=false
  for(const bad of [{limit:0},{limit:101},{cursor:null},{kind:'payment'},{supplierId:-1},{employeeId:1.5},
    {from:'2025-02-29'},{from:'2024-01-02',to:'2024-01-01'},{get kind(){called=true;return 'return'}}])
    fail(r.history(bad))
  assert.equal(called,false)
  fail(r.detail({id:1}))
  fail(r.detail({kind:'refund',id:1}),'NOT_FOUND')
  assert.deepEqual(ok(r.history()),{items:[],more:false,nextCursor:null})
})
test('caller transactions and cashier restrictions are respected',t=>{
  const r=fixture(t)
  r.db.exec('BEGIN')
  fail(r.history(),'BUSY')
  assert.ok(r.db.isTransaction)
  r.db.exec('ROLLBACK')
  r.state.user.role='cashier'
  fail(r.history(),'FORBIDDEN')
  fail(r.detail({kind:'refund',id:2}),'FORBIDDEN')
})
test('legacy missing reasons stay null, never fabricated',t=>{
  const r=fixture(t)
  r.db.exec("DROP TRIGGER stock_no_update; UPDATE stock_movements SET notes=NULL")
  assert.equal(ok(r.detail({kind:'return',id:3})).reason,null)
})
test('corrupt return amount blocks even a refund-only page and detail',t=>{
  const r=fixture(t)
  r.db.exec('DROP TRIGGER purchase_items_no_update; UPDATE purchase_items SET discount_minor=1 WHERE id=3')
  fail(r.history({kind:'refund'}),'FAILED')
  fail(r.detail({kind:'return',id:3}),'FAILED')
  assert.equal(r.db.isTransaction,false)
})
