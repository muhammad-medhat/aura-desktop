import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { runMigrations } from '../src/main/database/migrate.ts'
import { createSupplierService } from '../src/main/services/supplierService.ts'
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
  const svc=createSupplierService(db,perms)
  const draft={supplierId:1,supplierInvoiceNo:'A1',discountMinor:30,lines:[
    {variantId:1,quantity:'2',unitCostMinor:100,discountMinor:20},
    {variantId:2,quantity:'١٫٢٥',unitCostMinor:302,discountMinor:0}]}
  db.exec(`INSERT INTO categories(name_ar) VALUES('أقمشة');
    UPDATE products SET name_ar='شريط',category_id=1 WHERE id=2;
    INSERT INTO product_variants(product_id,unit_id,sku,barcode,name_ar,cost_minor,price_minor)
      SELECT 2,id,'0012','X-03','أحمر',250,420 FROM units WHERE code='m'`)
  return {db,auth,perms,state,svc,draft,...createPurchaseRepository(db,perms)}
}
function ok(result){assert.equal(result.ok,true,JSON.stringify(result));return result.data}
function fail(result,code='INVALID_INPUT'){assert.deepEqual(result,{ok:false,code})}

test('supplier picker and draft use live active supplier and current bilingual variant labels',t=>{
  const {svc,draft,validateDraft,db}=shop(t)
  assert.deepEqual(ok(svc.lookupSuppliers({search:'نور'})).items,[{id:1,name:'نور',phoneLast4:'5678'}])
  const resolved=ok(validateDraft(draft))
  assert.equal(resolved.supplierName,'نور')
  assert.deepEqual(resolved.lines.map(l=>[l.itemName,l.quantityScaled,l.unitCostMinor,l.suggestedCostMinor]),
    [['Ring',2,100,80],['شريط / Blue',1250,302,300]])
  fail(validateDraft({...draft,supplierId:99}),'NOT_FOUND')
  db.exec('UPDATE suppliers SET is_active=0 WHERE id=1')
  fail(validateDraft(draft),'INACTIVE')
  assert.equal(db.isTransaction,false)
})
test('lookup preserves leading zeros and separates SKU, barcode and exact variant modes',t=>{
  const {resolveVariant}=shop(t)
  assert.equal(ok(resolveVariant({mode:'sku',sku:'0012'})).variantId,3)
  assert.equal(ok(resolveVariant({mode:'barcode',barcode:'0012'})).variantId,1)
  assert.equal(ok(resolveVariant({mode:'sku',sku:'r'})).variantId,1)
  assert.equal(ok(resolveVariant({mode:'variant',variantId:3})).itemName,'شريط / أحمر')
  for(const barcode of ['12','x-03','X','%'])fail(resolveVariant({mode:'barcode',barcode}),'NOT_FOUND')
  for(const input of [{mode:'variant',variantId:0},{mode:'sku',sku:' '},{mode:'barcode',barcode:12},
    {mode:'sku',sku:'R',barcode:'0012'},{mode:'product',productId:1}])fail(resolveVariant(input))
})
test('zero stock is eligible, scans return editable copies and duplicate scans never merge',t=>{
  const {draft,addPurchaseItem,validateDraft,db}=shop(t)
  const empty={...draft,lines:[],discountMinor:0}
  fail(validateDraft(empty))
  const next=ok(addPurchaseItem({draft:empty,source:{mode:'sku',sku:'R'},quantity:'٢'}))
  assert.equal(empty.lines.length,0)
  assert.deepEqual(next.lines,[{variantId:1,quantity:'٢',unitCostMinor:80,discountMinor:0}])
  fail(addPurchaseItem({draft:next,source:{mode:'barcode',barcode:'0012'},quantity:'1'}),'DUPLICATE_VARIANT')
  fail(validateDraft({...draft,lines:[...draft.lines,draft.lines[0]]}),'DUPLICATE_VARIANT')
  db.exec('UPDATE products SET is_active=0 WHERE id=1')
  fail(addPurchaseItem({draft:next,source:{mode:'variant',variantId:3},quantity:'1'}),'INACTIVE')
})
test('any inactive dependency prevents draft use',t=>{
  const {db,validateDraft,resolveVariant,draft}=shop(t)
  for(const table of ['product_variants','products','units','categories']){
    db.exec('UPDATE '+table+' SET is_active=0')
    fail(validateDraft(draft),'INACTIVE')
    fail(resolveVariant({mode:'sku',sku:'B'}),'INACTIVE')
    db.exec('UPDATE '+table+' SET is_active=1')
  }
  draft.lines[0].variantId=998
  fail(validateDraft(draft),'NOT_FOUND')
})
test('quantities use exact unit precision for English, Arabic and Persian digits',t=>{
  const {db,draft,validateDraft}=shop(t)
  for(const [quantity,n] of [['٠٫٠٠١',1],['۱۲.۳۴۵',12345],['1.20',1200],['2',2000]]){
    draft.lines[1].quantity=quantity
    assert.equal(ok(validateDraft(draft)).lines[1].quantityScaled,n)
  }
  for(const invalid of [1,null,'0','-1','1e3','+2','0.0001','١٫٢٣٤٥','1,000','9007199254740992','']){
    draft.lines[1].quantity=invalid
    fail(validateDraft(draft),'INVALID_QUANTITY')
  }
  draft.lines[1].quantity='1'
  draft.lines[0].quantity='1.5'
  fail(validateDraft(draft),'INVALID_QUANTITY')
  db.exec("INSERT INTO units(code,name_ar,name_en,decimal_places) VALUES('pair','زوج','Pair',2)")
  db.exec("INSERT INTO product_variants(product_id,unit_id,sku,name_en,cost_minor,price_minor) SELECT 2,id,'Q','Pair',10,30 FROM units WHERE code='pair'")
  draft.lines=[{...draft.lines[0],variantId:4,quantity:'0.05'}]
  assert.equal(ok(validateDraft(draft)).lines[0].quantityScaled,5)
})
test('supplier invoice references, safe amounts, actor and draft shape are checked',t=>{
  const {db,draft,validateDraft}=shop(t)
  for(const change of [{supplierInvoiceNo:' '},{supplierInvoiceNo:'a'.repeat(101)},{supplierInvoiceNo:'A\0B'},
    {supplierId:1.5},{userId:1},{supplierName:'Other'},{totalMinor:4}])fail(validateDraft({...draft,...change}))
  fail(validateDraft(draft,1))
  for(const n of [-1,0.05,2**53,NaN,'1']){
    fail(validateDraft({...draft,discountMinor:n}),'INVALID_DISCOUNT')
    fail(validateDraft({...draft,lines:[{...draft.lines[0],unitCostMinor:n}]}))
    fail(validateDraft({...draft,lines:[{...draft.lines[0],discountMinor:n}]}),'INVALID_DISCOUNT')
  }
  db.exec("INSERT INTO purchases(invoice_no,supplier_id,supplier_name,supplier_invoice_no,user_id) VALUES('PUR-1',1,'نور','a1',1)")
  fail(validateDraft(draft),'DUPLICATE_INVOICE')
  ok(validateDraft({...draft,supplierId:2}))
  ok(validateDraft({...draft,supplierInvoiceNo:null}))
})
test('accessors, proxy traps and sparse or extended arrays never supply data',t=>{
  const {draft,validateDraft,resolveVariant}=shop(t)
  let called=false
  const trap=()=>{called=true;throw Error('access')}
  const lines=[...draft.lines]
  Object.defineProperty(lines,0,{get:trap})
  for(const input of [new Proxy(draft,{getPrototypeOf:trap}),{...draft,get lines(){return trap()}},
    {...draft,lines},{...draft,lines:new Array(2)},{...draft,lines:Object.assign([...draft.lines],{extra:1})},
    {...draft,lines:[{...draft.lines[0],get quantity(){return trap()}}]}])fail(validateDraft(input))
  fail(resolveVariant({get mode(){return trap()}}))
  assert.equal(called,false)
})
test('100 unique variants retain request order and line 101 is rejected',t=>{
  const {db,draft,validateDraft,addPurchaseItem}=shop(t)
  const insert=db.prepare("INSERT INTO product_variants(product_id,unit_id,sku,name_en,cost_minor,price_minor) SELECT 2,id,?,?,1,2 FROM units WHERE code='pcs'")
  draft.lines=Array.from({length:100},(_,i)=>({...draft.lines[0],variantId:insert.run('SKU'+i,'V'+i).lastInsertRowid})).reverse()
  assert.deepEqual(ok(validateDraft(draft)).lines.map(l=>l.variantId),draft.lines.map(l=>l.variantId))
  fail(addPurchaseItem({draft,source:{mode:'sku',sku:'B'},quantity:'1'}))
  draft.lines.push({...draft.lines[0],variantId:1})
  fail(validateDraft(draft))
})
test('only authorized Pro management sessions receive purchase data',t=>{
  const {db,auth,state,draft,perms}=shop(t)
  function denied(api){
    fail(api.resolveVariant({mode:'sku',sku:'R'}),'FORBIDDEN')
    fail(api.validateDraft(draft),'FORBIDDEN')
    fail(api.addPurchaseItem(null),'FORBIDDEN')
  }
  denied(createPurchaseRepository(db,createPermissionService(auth,createPolicy(true,'pro'))))
  for(const key of ['suppliers.manage','suppliers.balances','purchases.manage','products.cost']){
    denied(createPurchaseRepository(db,{requirePermission(k){if(k===key)throw Error();return perms.requirePermission(k)}}))
  }
  const api=createPurchaseRepository(db,perms)
  state.status='locked';denied(api)
  state.status='authenticated';state.user.role='cashier';denied(api)
  state.user.role='manager'
  db.exec("UPDATE users SET role_id=(SELECT id FROM roles WHERE code='manager')")
  ok(api.validateDraft(draft))
  db.exec('UPDATE users SET is_active=0')
  fail(api.validateDraft(draft),'FORBIDDEN')
})
test('read-only snapshot rejects session changes and leaves caller transactions intact',t=>{
  const {db,draft,perms,state,validateDraft}=shop(t)
  const before=db.prepare('SELECT total_changes() n').get().n
  ok(validateDraft(draft))
  let count=0
  const api=createPurchaseRepository(db,{requirePermission(key){
    if(key==='purchases.manage' && ++count===2)state.user={...state.user}
    return perms.requirePermission(key)
  }})
  fail(api.validateDraft(draft),'FORBIDDEN')
  assert.equal(db.isTransaction,false)
  db.exec('BEGIN IMMEDIATE')
  fail(validateDraft(draft),'BUSY')
  assert.ok(db.isTransaction)
  db.exec('ROLLBACK')
  assert.equal(db.prepare('SELECT total_changes() n').get().n,before)
})
