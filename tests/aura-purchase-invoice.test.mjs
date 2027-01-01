import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { runMigrations } from '../src/main/database/migrate.ts'
import { createPolicy } from '../src/main/editionPolicy.ts'
import { createPermissionService } from '../src/main/services/permissionService.ts'
import { createPurchaseRepository } from "../src/main/database/purchaseRepository.ts"

function shop(t, disk = false){
  const dir = disk ? mkdtempSync(join(tmpdir(), 'aura-post-')) : null
  const file = dir ? join(dir, 'shop.db') : ':memory:'
  let db
  // Windows requires SQLite handles to be closed before directory removal.
  t.after(() => {
    if (db?.isOpen) db.close()
    if (dir) rmSync(dir, {recursive:true, force:true, maxRetries:5, retryDelay:100})
  })
  db = new DatabaseSync(file)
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
  return {file,db,auth,perms,state,draft,...createPurchaseRepository(db,perms)}
}
function ok(result){assert.equal(result.ok,true,JSON.stringify(result));return result.data}
function fail(result,code='INVALID_INPUT'){assert.deepEqual(result,{ok:false,code})}
import { mkdtempSync,rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createSupplierService } from '../src/main/services/supplierService.ts'

function request(repo,draft=repo.draft) {
  return {draft,expected:ok(repo.quotePurchase(draft)),payments:[]}
}
function snapshot(db){
  return ['purchases','purchase_items','stock_movements','supplier_payments','settings','inventory_balances']
    .map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY 1').all())
}
function rejected(repo,input,code){
  const before=snapshot(repo.db)
  fail(repo.postPurchase(input),code)
  assert.equal(repo.db.isTransaction,false)
  assert.deepEqual(snapshot(repo.db),before)
  assert.deepEqual(repo.db.prepare('PRAGMA foreign_key_check').all(),[])
}
test('post creates one immutable invoice with exact receipt lines, employee, opening stock delta and debt',t=>{
  const repo=shop(t), {db,perms}=repo
  db.exec("INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled) VALUES(2,1,'opening',500)")
  const input=request(repo)
  const p=ok(repo.postPurchase(input))
  assert.deepEqual(p,{...input.expected,purchaseId:1,invoiceNo:'PUR-000001',balanceMinor:528,paidMinor:0})
  assert.equal(db.prepare('SELECT user_id FROM purchases').get().user_id,1)
  assert.deepEqual(db.prepare(`SELECT i.variant_id,i.sku,i.item_name,i.unit_code,i.quantity_scaled,i.unit_cost_minor,
    i.gross_minor,i.discount_minor,i.total_minor,m.user_id,m.quantity_change_scaled,m.movement_type
    FROM purchase_items i JOIN stock_movements m ON i.movement_id=m.id AND m.variant_id=i.variant_id
    WHERE i.purchase_id=1 ORDER BY i.id`).all().map(Object.values),[
    [1,'R','Ring','pcs',2,100,200,30,170,1,2,'purchase'],
    [2,'B','شريط / Blue','m',1250,302,378,20,358,1,1250,'purchase']])
  assert.deepEqual(db.prepare('SELECT quantity_scaled n FROM inventory_balances ORDER BY variant_id').all().map(r=>r.n),[2,1750,0])
  const svc=createSupplierService(db,perms)
  assert.equal(ok(svc.getSupplierBalance(1)).owedMinor,528)
  fail(svc.setSupplierActive({expected:ok(svc.getSupplier(1)),active:false}),'UNSETTLED_INVOICES')
  const before=snapshot(db)
  db.exec("UPDATE products SET name_en='New';UPDATE product_variants SET name_en='Green',cost_minor=1 WHERE id=2;UPDATE suppliers SET name='New' WHERE id=1")
  assert.equal(ok(svc.getSupplierPurchases({supplierId:1})).items[0].supplierName,'نور')
  assert.deepEqual(snapshot(db),before)
  assert.throws(()=>db.exec("UPDATE purchases SET supplier_name='Rewrite'"))
  assert.throws(()=>db.exec('DELETE FROM purchase_items'))
})
test('same supplier reference is unique ignoring ASCII case, other suppliers can reuse it',t=>{
  const r=shop(t), input=request(r)
  ok(r.postPurchase(input))
  rejected(r,input,'DUPLICATE_INVOICE')
  input.draft.supplierInvoiceNo='a1'
  rejected(r,input,'DUPLICATE_INVOICE')
  input.draft.supplierId=2
  assert.equal(ok(r.postPurchase(request(r))).invoiceNo,'PUR-000002')
})
test('custom start, padding, independent counter, missing references and existing internal numbers',t=>{
  const r=shop(t)
  r.db.exec(`UPDATE settings SET value='PO/' WHERE key='invoice.purchases_prefix';
    UPDATE settings SET value='3' WHERE key='invoice.number_width';
    UPDATE settings SET value='41' WHERE key='invoice.start_number';
    INSERT INTO settings VALUES('invoice.sales_next','97')`)
  r.draft.supplierInvoiceNo=null
  assert.equal(ok(r.postPurchase(request(r))).invoiceNo,'PO/041')
  r.db.exec("UPDATE settings SET value='1' WHERE key='invoice.purchases_next'")
  assert.equal(ok(r.postPurchase(request(r))).invoiceNo,'PO/042')
  assert.equal(r.db.prepare("SELECT value FROM settings WHERE key='invoice.sales_next'").get().value,'97')
})
test('invalid settings do not consume a number',t=>{
  const r=shop(t), input=request(r)
  for(const [key,value] of [['purchases_prefix',' '],['purchases_prefix','P\0x'],['number_width','17'],
    ['start_number','0'],['purchases_next','1e2'],['purchases_next',String(Number.MAX_SAFE_INTEGER)]]){
    r.db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)').run('invoice.'+key,value)
    rejected(r,input,'INVALID_INVOICE_SETTINGS')
    if(key==='purchases_next')r.db.exec("DELETE FROM settings WHERE key='invoice.purchases_next'")
    else r.db.prepare('UPDATE settings SET value=? WHERE key=?').run('1','invoice.'+key)
  }
})
test('re-resolve live names, costs, active flags and supplier inside writer lock',t=>{
  const r=shop(t), input=request(r)
  input.draft.lines[0].unitCostMinor++
  rejected(r,input,'STALE_RECORD')
  input.draft.lines[0].unitCostMinor--
  r.db.exec("UPDATE products SET name_en='Updated' WHERE id=1")
  rejected(r,input,'STALE_RECORD')
  r.db.exec("UPDATE products SET name_en='Ring' WHERE id=1;UPDATE suppliers SET name='Updated' WHERE id=1")
  rejected(r,input,'STALE_RECORD')
  r.db.exec('UPDATE product_variants SET is_active=0')
  rejected(r,input,'INACTIVE')
})
test('forged snapshots, accessors, injected user, unsupported payments and extra arguments are refused',t=>{
  const r=shop(t), input=request(r)
  let called=false
  const lines=[...input.expected.lines]
  Object.defineProperty(lines,0,{get(){called=true;throw Error()}})
  rejected(r,{...input,expected:{...input.expected,lines}},'INVALID_INPUT')
  assert.equal(called,false)
  rejected(r,{...input,userId:999},'INVALID_INPUT')
  rejected(r,{...input,payments:[{amountMinor:1}]},'INVALID_PAYMENT')
  rejected(r,{...input,expected:{...input.expected,totalMinor:1}},'STALE_RECORD')
  fail(r.postPurchase(input,{}))
})
for(const [event,action] of [
  ['INSERT ON purchases',"SELECT RAISE(FAIL,'header')"],
  ['INSERT ON purchase_items WHEN NEW.variant_id=2',"SELECT RAISE(FAIL,'line')"],
  ['INSERT ON stock_movements WHEN NEW.variant_id=2',"SELECT RAISE(FAIL,'movement')"],
  ['INSERT ON purchase_items',"UPDATE settings SET value='999' WHERE key='invoice.purchases_next'"]
]){
  test('rollback and retry after '+event+' '+action,t=>{
    const r=shop(t), input=request(r)
    r.db.exec('CREATE TEMP TRIGGER fault AFTER '+event+' BEGIN '+action+'; END')
    rejected(r,input,'FAILED')
    r.db.exec('DROP TRIGGER fault')
    assert.equal(ok(r.postPurchase(input)).invoiceNo,'PUR-000001')
  })
}
test('deferred constraint failure at commit rolls back all writes',t=>{
  const r=shop(t)
  r.db.exec(`CREATE TABLE fault(id INTEGER REFERENCES purchases(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TEMP TRIGGER late AFTER INSERT ON purchase_items BEGIN INSERT INTO fault VALUES(-1); END`)
  rejected(r,request(r),'FAILED')
  assert.deepEqual(r.db.prepare('SELECT * FROM fault').all(),[])
})
test('locked account at commit, Standard edition and session replacement cannot post',t=>{
  const r=shop(t), input=request(r)
  const standard=createPurchaseRepository(r.db,createPermissionService(r.auth,createPolicy(true)))
  fail(standard.postPurchase(input),'FORBIDDEN')
  r.db.function('revoke',()=>{r.state.user={...r.state.user};return 1})
  r.db.exec('CREATE TEMP TRIGGER late AFTER INSERT ON purchases BEGIN SELECT revoke(); END')
  rejected(r,input,'FORBIDDEN')
  r.state.status='locked'
  rejected(r,input,'FORBIDDEN')
})
test('safe stock and aggregate payable limits checked even if individual invoices fit',t=>{
  const r=shop(t)
  r.db.prepare("INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled) VALUES(1,1,'opening',?)").run(Number.MAX_SAFE_INTEGER)
  rejected(r,request(r),'AMOUNT_OVERFLOW')
  r.draft.lines=[{variantId:2,quantity:'1',unitCostMinor:Number.MAX_SAFE_INTEGER,discountMinor:0}]
  r.draft.discountMinor=0
  ok(r.postPurchase(request(r)))
  r.draft.supplierInvoiceNo='A2'
  r.draft.lines[0].unitCostMinor=1
  rejected(r,request(r),'AMOUNT_OVERFLOW')
})
test('independent writers serialize, recheck duplicate references and preserve outer transactions',t=>{
  const r=shop(t,true), input=request(r)
  const db=new DatabaseSync(r.file)
  try{
    db.exec('PRAGMA busy_timeout=0; PRAGMA foreign_keys=ON')
    const other=createPurchaseRepository(db,r.perms)
    const second=ok(other.quotePurchase(r.draft))
    r.db.exec('BEGIN IMMEDIATE')
    fail(r.postPurchase(input),'BUSY')
    assert.ok(r.db.isTransaction)
    fail(other.postPurchase(input),'BUSY')
    r.db.exec('ROLLBACK')
    ok(r.postPurchase(input))
    fail(other.postPurchase({...input,expected:second}),'DUPLICATE_INVOICE')
    assert.equal(db.prepare('SELECT count(*) n FROM stock_movements').get().n,2)
  }finally{db.close()}
})
