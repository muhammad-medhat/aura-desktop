import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { runMigrations } from '../../src/main/database/migrate.ts'
import { createSupplierService } from '../../src/main/services/supplierService.ts'
import { createPolicy } from '../../src/main/editionPolicy.ts'
import { createPermissionService } from '../../src/main/services/permissionService.ts'
import { quote,post,pay,resolve } from './reference.mjs'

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
  const price=()=>quote(db,perms,draft)
  const save=(payments=[],expected=price())=>post(db,perms,{draft,expected,payments})
  return {db,perms,auth,state,svc,draft,price,save}
}
const payment=(amountMinor,method='cash')=>({method,amountMinor,reference:null})
function snapshot(db){
  return ['purchases','purchase_items','stock_movements','supplier_payments','settings']
    .map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY 1').all())
}
function unchanged(db,run,pattern){
  const initial=snapshot(db)
  assert.throws(run,pattern)
  assert.equal(db.isTransaction,false)
  assert.deepEqual(snapshot(db),initial)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
}

test('active selection by supplier, SKU, barcode and variant including zero stock',t=>{
  const {db,svc}=shop(t)
  assert.deepEqual(svc.lookupSuppliers({search:'نور'}).data.items,[{id:1,name:'نور',phoneLast4:'5678'}])
  assert.equal(resolve(db,{mode:'barcode',barcode:'0012'}).sku,'R')
  assert.equal(resolve(db,{mode:'sku',sku:'b'}).itemName,'Ribbon / Blue')
  assert.equal(resolve(db,{mode:'variant',variantId:2}).decimalPlaces,3)
})
test('quote rounds half up, applies line discount before allocated discount and writes nothing',t=>{
  const {db,price}=shop(t)
  const before=snapshot(db), q=price()
  assert.deepEqual(q.lines.map(l=>[l.quantityScaled,l.grossMinor,l.discountMinor,l.totalMinor]),
    [[2,200,30,170],[1250,378,20,358]])
  assert.deepEqual([q.grossMinor,q.discountMinor,q.totalMinor],[578,50,528])
  assert.deepEqual(snapshot(db),before)
})
test('tie breaks by variant id while preserving line order',t=>{
  const {draft,price}=shop(t)
  draft.lines.reverse()
  for(const l of draft.lines)Object.assign(l,{quantity:'1',unitCostMinor:1,discountMinor:0})
  draft.discountMinor=1
  assert.deepEqual(price().lines.map(l=>l.totalMinor),[1,0])
})
test('post, split settlement, stock links, supplier views and historic snapshots',t=>{
  const {db,svc,save,perms}=shop(t)
  const p=save([payment(100),payment(200,'card')])
  assert.equal(p.invoiceNo,'PUR-000001')
  assert.deepEqual(svc.getSupplierBalance(1).data,{supplierId:1,owedMinor:228,refundDueMinor:0,balanceMinor:228})
  assert.deepEqual(db.prepare('SELECT quantity_scaled n FROM inventory_balances ORDER BY variant_id').all().map(r=>r.n),[2,1250])
  assert.equal(db.prepare(`SELECT count(*) n FROM purchase_items i JOIN stock_movements m ON i.movement_id=m.id
    WHERE m.variant_id=i.variant_id AND m.quantity_change_scaled=i.quantity_scaled AND m.user_id=1 AND movement_type='purchase'`).get().n,2)
  assert.equal(db.prepare('SELECT cost_minor FROM product_variants WHERE id=1').get().cost_minor,80)
  const input={purchaseId:p.purchaseId,expectedBalanceMinor:228,payments:[payment(200,'transfer'),payment(28,'wallet')]}
  assert.equal(pay(db,perms,input).balanceMinor,0)
  unchanged(db,()=>pay(db,perms,input),/STALE_RECORD/)
  db.exec("UPDATE suppliers SET name='Changed' WHERE id=1; UPDATE products SET name_en='New'")
  const old=svc.getSupplierPurchases({supplierId:1}).data.items[0]
  assert.deepEqual([old.supplierName,old.paidMinor,old.balanceMinor],['نور',528,0])
  assert.equal(db.prepare('SELECT item_name FROM purchase_items WHERE variant_id=2').get().item_name,'Ribbon / Blue')
})
test('supplier invoice unique within supplier, counter independent and rollback safe',t=>{
  const {db,draft,save}=shop(t)
  assert.equal(save().balanceMinor,528)
  draft.supplierInvoiceNo='a1'
  unchanged(db,()=>save(),/DUPLICATE_INVOICE/)
  draft.supplierId=2
  assert.equal(save().invoiceNo,'PUR-000002')
  assert.deepEqual(db.prepare('SELECT quantity_scaled n FROM inventory_balances ORDER BY variant_id').all().map(r=>r.n),[4,2500])
})
test('invalid precision, zero, duplicate variants, overflow and excessive discounts',t=>{
  const {db,draft,save}=shop(t)
  for(const quantity of ['1.1','0','-2','1e2','١٫٢']) {
    draft.lines[0].quantity=quantity
    unchanged(db,()=>save(),/INVALID_QUANTITY/)
  }
  draft.lines[0].quantity='2'
  draft.lines[0].unitCostMinor=Number.MAX_SAFE_INTEGER
  unchanged(db,()=>save(),/AMOUNT_OVERFLOW/)
  draft.lines[0].unitCostMinor=100
  draft.discountMinor=559
  unchanged(db,()=>save(),/INVALID_DISCOUNT/)
  draft.discountMinor=0
  draft.lines.push(draft.lines[0])
  unchanged(db,()=>save(),/DUPLICATE_VARIANT/)
})
test('stale quotes and inactive dependencies fail before stock changes',t=>{
  const {db,price,save}=shop(t)
  const q=price()
  db.exec("UPDATE suppliers SET name='New' WHERE id=1")
  unchanged(db,()=>save([],q),/STALE_RECORD/)
  for(const table of ['suppliers','products','product_variants','units']){
    db.exec('UPDATE '+table+' SET is_active=0')
    unchanged(db,()=>save([],q),/INACTIVE/)
    db.exec('UPDATE '+table+' SET is_active=1')
  }
})
test('late invalid payment and second-line failure unwind header, sequence, stock and payments',t=>{
  const {db,save}=shop(t)
  unchanged(db,()=>save([payment(100),payment(429)]),/INVALID_PAYMENT/)
  db.exec("CREATE TEMP TRIGGER fault AFTER INSERT ON purchase_items WHEN NEW.variant_id=2 BEGIN SELECT RAISE(FAIL,'fault'); END")
  unchanged(db,()=>save(),/fault/)
  db.exec('DROP TRIGGER fault')
  assert.equal(save([payment(528)]).invoiceNo,'PUR-000001')
})
test('invalid settings, competing transaction and revocation at commit',t=>{
  const {db,save,state}=shop(t)
  db.exec("UPDATE settings SET value='0' WHERE key='invoice.number_width'")
  unchanged(db,()=>save(),/INVALID_INVOICE_SETTINGS/)
  db.exec("UPDATE settings SET value='6' WHERE key='invoice.number_width'; BEGIN")
  assert.throws(()=>save(),/BUSY/)
  assert.ok(db.isTransaction)
  db.exec('ROLLBACK')
  db.function('lock_session',()=>{state.status='locked';return 1})
  db.exec('CREATE TEMP TRIGGER revoke AFTER INSERT ON supplier_payments BEGIN SELECT lock_session(); END')
  unchanged(db,()=>save([payment(1)]),/FORBIDDEN/)
})
test('edition and role boundaries',t=>{
  const {db,auth,state,draft,price}=shop(t)
  assert.throws(()=>quote(db,createPermissionService(auth,createPolicy(true,'pro')),draft),/FORBIDDEN/)
  state.user.role='cashier'
  assert.throws(price,/FORBIDDEN/)
})
