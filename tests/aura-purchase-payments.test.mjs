import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { runMigrations } from '../src/main/database/migrate.ts'
import { createPolicy } from '../src/main/editionPolicy.ts'
import { createPermissionService } from '../src/main/services/permissionService.ts'
import { createPurchaseRepository } from "../src/main/database/purchaseRepository.ts"

function shop(t, disk = false){
  const dir = disk ? mkdtempSync(join(tmpdir(), 'aura-payment-')) : null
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
const part=(amountMinor,method='cash',reference=null)=>({method,amountMinor,reference})
const post=(r,payments=[])=>ok(r.postPurchase({...request(r),payments}))
const pay=(p,...payments)=>({purchaseId:p.purchaseId,expectedBalanceMinor:p.balanceMinor,payments})
const payments=db=>db.prepare('SELECT * FROM supplier_payments ORDER BY id').all()
const stock=db=>db.prepare('SELECT * FROM stock_movements ORDER BY id').all()

test('cash, card, bank transfer and wallet settle one purchase across multiple calls',t=>{
  const r=shop(t), svc=createSupplierService(r.db,r.perms)
  const p=post(r,[part(100),part(200,'card','POS-01')])
  assert.deepEqual([p.paidMinor,p.balanceMinor],[300,228])
  assert.equal(ok(svc.getSupplierBalance(1)).owedMinor,228)
  const original=stock(r.db)
  const partial=ok(r.payPurchase(pay(p,part(100,'transfer','BANK-01'))))
  assert.deepEqual(partial,{purchaseId:1,paidMinor:400,balanceMinor:128})
  const settled=ok(r.payPurchase(pay(partial,part(28,'wallet','W-01'),part(100))))
  assert.deepEqual(settled,{purchaseId:1,paidMinor:528,balanceMinor:0})
  assert.deepEqual(stock(r.db),original)
  assert.equal(ok(svc.getSupplierBalance(1)).owedMinor,0)
  assert.equal(ok(svc.getSupplierPurchases({supplierId:1})).items[0].sentMinor,528)
  assert.deepEqual(payments(r.db).map(p=>[p.method,p.amount_minor,p.reference]),[
    ['cash',100,null],['card',200,'POS-01'],['transfer',100,'BANK-01'],['wallet',28,'W-01'],['cash',100,null]])
  assert.ok(payments(r.db).every(p=>p.user_id===1&&p.direction==='payment'&&p.purchase_id===1))
})
test('fully paid and free invoices cannot take additional payments',t=>{
  const r=shop(t), p=post(r,[part(528)])
  assert.equal(p.balanceMinor,0)
  fail(r.payPurchase({purchaseId:p.purchaseId,expectedBalanceMinor:528,payments:[part(1)]}),'STALE_RECORD')
  r.draft.supplierInvoiceNo='FREE'
  r.draft.discountMinor=558
  rejected(r,{...request(r),payments:[part(1)]},'INVALID_PAYMENT')
  assert.equal(post(r).balanceMinor,0)
  assert.equal(payments(r.db).length,1)
})
test('posting rejects aggregate overpayment, unsafe values, malformed references and extra fields',t=>{
  const r=shop(t), input=request(r)
  for(const list of [[part(500),part(29)],[part(529)],[part(0)],[part(-1)],[part(0.5)],
    [part(2**53)],[part('1')],[part(10,'bank')],[part(10,'card',' a')],[part(1,'wallet','x'.repeat(101))],
    [part(1,'transfer','a\0b')],[{...part(1),userId:2}],[{...part(1),direction:'refund'}],
    Array(11).fill(part(1)),new Array(2),null]){
    rejected(r,{...input,payments:list},'INVALID_PAYMENT')
  }
  assert.equal(post(r,Array(10).fill(part(1))).balanceMinor,518)
})
test('reject getter and proxy payloads before reading caller code',t=>{
  const r=shop(t), p=post(r)
  let called=false
  const trap=()=>{called=true;throw Error()}
  const a=[];Object.defineProperty(a,0,{get:trap})
  for(const list of [a,new Proxy([],{get:trap}),[{...part(1),get method(){return trap()}}]]){
    fail(r.payPurchase({...pay(p),payments:list}),'INVALID_PAYMENT')
  }
  fail(r.payPurchase({...pay(p),get payments(){return trap()}}))
  assert.equal(called,false)
  assert.equal(payments(r.db).length,0)
})
test('exact outstanding amount required, positive settlements only, no cross-invoice borrowing',t=>{
  const r=shop(t), p=post(r,[part(500)])
  r.draft.supplierInvoiceNo='B';post(r)
  const before=snapshot(r.db)
  fail(r.payPurchase(pay(p)),'INVALID_PAYMENT')
  fail(r.payPurchase(pay(p,part(27),part(2))),'INVALID_PAYMENT')
  fail(r.payPurchase({...pay(p,part(1)),purchaseId:99}),'NOT_FOUND')
  fail(r.payPurchase({...pay(p,part(1)),expectedBalanceMinor:29}),'STALE_RECORD')
  fail(r.payPurchase({...pay(p,part(1)),expectedBalanceMinor:0}))
  fail(r.payPurchase({...pay(p,part(1)),userId:1}))
  assert.deepEqual(snapshot(r.db),before)
})
for(const initial of [true,false])test('second split failure rolls back '+(initial?'posting and counter':'later payments'),t=>{
  const r=shop(t), input=request(r), p=initial?null:post(r)
  const parts=[part(100),part(200,'card')]
  r.db.exec(`CREATE TEMP TRIGGER fault AFTER INSERT ON supplier_payments WHEN NEW.method='card'
    BEGIN SELECT RAISE(FAIL,'private payment error'); END`)
  const before=snapshot(r.db)
  fail(initial?r.postPurchase({...input,payments:parts}):r.payPurchase(pay(p,...parts)),'FAILED')
  assert.deepEqual(snapshot(r.db),before)
  assert.equal(r.db.isTransaction,false)
  r.db.exec('DROP TRIGGER fault')
  const result=initial?post(r,parts):ok(r.payPurchase(pay(p,...parts)))
  assert.equal(result.balanceMinor,228)
  if(initial)assert.equal(result.invoiceNo,'PUR-000001')
})
test('revoked session, denied edition, caller transaction and late foreign key failures',t=>{
  const r=shop(t), input=pay(post(r),part(100)), before=snapshot(r.db)
  const standard=createPurchaseRepository(r.db,createPermissionService(r.auth,createPolicy(true)))
  fail(standard.payPurchase(input),'FORBIDDEN')
  r.db.exec('BEGIN')
  fail(r.payPurchase(input),'BUSY')
  assert.ok(r.db.isTransaction)
  r.db.exec(`ROLLBACK; CREATE TABLE invalid(id INTEGER REFERENCES purchases(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TEMP TRIGGER late AFTER INSERT ON supplier_payments BEGIN INSERT INTO invalid VALUES(-1); END`)
  fail(r.payPurchase(input),'FAILED')
  r.db.function('revoke',()=>{r.state.status='locked';return 1})
  r.db.exec('DROP TRIGGER late; CREATE TEMP TRIGGER revoke AFTER INSERT ON supplier_payments BEGIN SELECT revoke(); END')
  fail(r.payPurchase(input),'FORBIDDEN')
  assert.deepEqual(snapshot(r.db),before)
  assert.equal(r.db.isTransaction,false)
})
test('supplier return reduces amount payable and pending refunds reject outgoing payments',t=>{
  const r=shop(t), p=post(r,[part(450)])
  r.db.exec(`INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled) VALUES(1,1,'supplier_return',-1);
    INSERT INTO purchase_items(purchase_id,variant_id,movement_id,original_item_id,sku,item_name,unit_code,
      quantity_scaled,unit_cost_minor,gross_minor,discount_minor) VALUES(1,1,last_insert_rowid(),1,'R','Ring','pcs',1,100,100,15)`)
  assert.equal(r.db.prepare('SELECT balance_minor n FROM purchase_balances').get().n,-7)
  fail(r.payPurchase(pay(p,part(1))),'STALE_RECORD')
  assert.equal(payments(r.db).length,1)
})
test('aggregate payable check accounts for payments made during posting',t=>{
  const r=shop(t)
  r.draft.lines=[{variantId:1,quantity:'1',unitCostMinor:Number.MAX_SAFE_INTEGER,discountMinor:0}]
  r.draft.discountMinor=0
  post(r)
  r.draft.supplierInvoiceNo='B'
  assert.equal(post(r,[part(Number.MAX_SAFE_INTEGER)]).balanceMinor,0)
})
test('separate SQLite writers cannot settle the same snapshot twice',t=>{
  const r=shop(t,true), input=pay(post(r),part(100))
  const second=new DatabaseSync(r.file)
  try {
    second.exec('PRAGMA busy_timeout=0')
    const other=createPurchaseRepository(second,r.perms)
    r.db.exec('BEGIN IMMEDIATE')
    fail(other.payPurchase(input),'BUSY')
    r.db.exec('ROLLBACK')
    ok(r.payPurchase(input))
    fail(other.payPurchase(input),'STALE_RECORD')
    assert.equal(payments(second).length,1)
  }finally{second.close()}
})
