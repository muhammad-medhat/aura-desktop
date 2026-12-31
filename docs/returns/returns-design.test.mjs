import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { runMigrations } from '../../src/main/database/migrate.ts'
import { createPolicy } from '../../src/main/editionPolicy.ts'
import { createPermissionService } from '../../src/main/services/permissionService.ts'

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'aura-checkout-'))
  const file = join(dir,'shop.db')
  const db = new DatabaseSync(file)
  t.after(()=>{ db.close(); rmSync(dir,{recursive:true,force:true,maxRetries:5}) })
  db.exec('PRAGMA foreign_keys=ON')
  runMigrations(db)
  db.exec(`INSERT INTO users(id,role_id,username,display_name,password_hash)
      SELECT 1,id,'owner','Owner','fixture' FROM roles WHERE code='admin';
    INSERT INTO users(id,role_id,username,display_name,password_hash)
      SELECT 2,id,'clerk','Clerk','fixture' FROM roles WHERE code='cashier';
    INSERT INTO customers(name) VALUES('منى');
    INSERT INTO products(id,name_en) VALUES(1,'Cord'),(2,'Ring');
    INSERT INTO product_variants(id,product_id,unit_id,sku,barcode,cost_minor,price_minor)
      SELECT 1,1,id,'C','00123',50,101 FROM units WHERE code='m';
    INSERT INTO product_variants(id,product_id,unit_id,sku,barcode,cost_minor,price_minor)
      SELECT 2,2,id,'R','ABC',20,100 FROM units WHERE code='pcs';
    INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled)
      VALUES(1,1,'opening',1500),(2,1,'opening',2)`)
  return {db,file}
}
const cord={variantId:1,quantityScaled:500,expectedPriceMinor:101,discountMinor:0}
const ring={variantId:2,quantityScaled:1,expectedPriceMinor:100,discountMinor:0}
const cash=tenderedMinor=>({method:'cash',tenderedMinor})
const card=amountMinor=>({method:'card',amountMinor})

import { createSalesCartService } from '../../src/main/services/salesCartService.ts'
import { createCustomerReads } from '../../src/main/database/customerReads.ts'
import { amount,revision,simulate } from './reference.mjs'

const full={mode:'full'}
const partial=(originalItemId,quantityScaled)=>({mode:'partial',lines:[{originalItemId,quantityScaled}]})
const refund=amountMinor=>({method:'cash',amountMinor})
function shop(t,paid=150,customerId=1){
  const {db,file}=fixture(t)
  const state={status:'authenticated',user:{id:1,role:'admin'},mustChangePassword:false}
  const permissions=createPermissionService({getStateForAuthorization:()=>state},createPolicy(false,paid<150?'pro':'standard'))
  const sales=createSalesCartService(db,permissions)
  function sell(){
    const result=sales.postSale({lines:[{...cord,discountMinor:1},ring],discountMinor:0,
      expectedTotalMinor:150,customerId,payments:paid?[cash(paid)]:[]})
    assert.ok(result.ok,JSON.stringify(result))
    return result.data.saleId
  }
  const saleId=sell()
  const request=(selection,expectedReturnMinor,expectedRefundableMinor,refunds=[])=>({
    saleId,expected:revision(db,saleId),selection,expectedReturnMinor,expectedRefundableMinor,refunds,reason:'Exchange'
  })
  const post=(...args)=>simulate(db,permissions,request(...args))
  const stock=()=>db.prepare('SELECT quantity_scaled n FROM inventory_balances ORDER BY variant_id').all().map(r=>r.n)
  const account=()=>createCustomerReads(db).getCustomerBalance(1).data
  return {db,file,permissions,state,request,post,stock,account,sell}
}
function snapshot(db){
  return ['sales','payments','sale_items','stock_movements','customer_balances','sale_balances']
    .map(table=>db.prepare('SELECT * FROM '+table).all())
}

test('full walk-in return restores stock and pays split refunds from the original invoice',t=>{
  const {db,stock,post}=shop(t,150,null)
  assert.deepEqual(stock(),[1000,1])
  assert.deepEqual(post(full,150,150,[refund(100),card(50)]),{returned:150,refunded:150,after:0})
  assert.deepEqual(stock(),[1500,2])
  assert.throws(()=>post(full,0,0),/NOT_RETURNABLE/)
  assert.equal(db.prepare('SELECT count(*) n FROM sales').get().n,1)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
})

test('partial then full returns preserve historical prices, names and rounding',t=>{
  const {db,post,stock}=shop(t)
  db.exec("UPDATE product_variants SET sku='NEW',price_minor=999,cost_minor=9 WHERE id=1")
  post(partial(1,250),25,25,[refund(25)])
  assert.deepEqual(stock(),[1250,1])
  post(full,125,125,[refund(125)])
  const lines=db.prepare('SELECT sku,unit_price_minor,unit_cost_minor,discount_minor,total_minor FROM sale_items WHERE original_item_id=1 ORDER BY id').all()
  assert.deepEqual(lines.map(x=>Object.values(x)),[['C',101,50,1,25],['C',101,50,0,25]])
  assert.deepEqual(stock(),[1500,2])
})

test('credit is reduced first, then only paid value becomes refundable',t=>{
  const {post,account,stock}=shop(t,70)
  post(partial(1,500),50,0)
  assert.equal(account().owedMinor,30)
  post(full,100,70,[refund(20)])
  assert.deepEqual(account(),{customerId:1,owedMinor:0,refundDueMinor:50,balanceMinor:-50})
  const before=stock()
  post(undefined,undefined,50,[refund(50)])
  assert.deepEqual(stock(),before)
  assert.equal(account().refundDueMinor,0)
  assert.throws(()=>post(undefined,undefined,0,[refund(1)]),/INVALID_REFUND/)
})

test('fully unpaid return cancels debt without creating a payment',t=>{
  const {db,post,account}=shop(t,0)
  post(full,150,0)
  assert.equal(account().owedMinor,0)
  assert.equal(db.prepare('SELECT count(*) n FROM payments').get().n,0)
})

test('another invoice cannot consume a pending refund',t=>{
  const {post,sell,account}=shop(t,75)
  sell()
  post(full,150,75)
  assert.deepEqual(account(),{customerId:1,owedMinor:75,refundDueMinor:75,balanceMinor:0})
})

test('duplicate, foreign, excessive, non-integer and return-of-return lines fail atomically',t=>{
  const {db,sell,post}=shop(t)
  sell()
  post(partial(1,100),10,10)
  const before=snapshot(db)
  for(const selection of [partial(3,1),partial(5,1),partial(1,401),partial(1,0),partial(1,0.5),
    {mode:'partial',lines:[...partial(1,100).lines,...partial(1,100).lines]}]){
    assert.throws(()=>post(selection,10,20),/INVALID_QUANTITY|NOT_RETURNABLE/)
    assert.deepEqual(snapshot(db),before)
  }
})

test('two connections reject stale quantities and stale refund claims',t=>{
  const {db,file,permissions,request,post}=shop(t)
  const b=new DatabaseSync(file)
  try{
    b.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0')
    const stale=request(partial(1,100),10,10)
    db.exec('BEGIN IMMEDIATE')
    assert.throws(()=>simulate(b,permissions,stale),e=>e.errcode===5)
    db.exec('ROLLBACK')
    post(partial(1,100),10,10)
    assert.throws(()=>simulate(b,permissions,stale),/STALE_INVOICE/)
    const due=request(undefined,undefined,10,[refund(5)])
    post(undefined,undefined,10,[refund(5)])
    assert.throws(()=>simulate(b,permissions,due),/STALE_INVOICE/)
  } finally {b.close()}
})

test('an excessive refund or failed second payment leaves the entire ledger untouched',t=>{
  const {db,post}=shop(t)
  const before=snapshot(db)
  assert.throws(()=>post(full,150,150,[refund(151)]),/INVALID_REFUND/)
  db.exec("CREATE TRIGGER reject_card BEFORE INSERT ON payments WHEN NEW.method='card' BEGIN SELECT RAISE(ABORT,'fail'); END")
  assert.throws(()=>post(full,150,150,[refund(50),card(100)]),/fail/)
  assert.deepEqual(snapshot(db),before)
  assert.equal(db.isTransaction,false)
})

test('missing invoices, unauthorized sessions and mismatched quotes cannot write',t=>{
  const {db,permissions,state,request,post}=shop(t)
  const before=snapshot(db)
  assert.throws(()=>simulate(db,permissions,{...request(full,150,150),saleId:999}),/NOT_FOUND/)
  assert.throws(()=>post(full,149,150),/STALE_INVOICE/)
  state.user={id:2,role:'cashier'}
  assert.throws(()=>post(full,150,150),/FORBIDDEN/)
  state.status='locked'
  assert.throws(()=>post(full,150,150),/FORBIDDEN/)
  assert.deepEqual(snapshot(db),before)
})

test('cumulative rounding conserves every unit of discount and net, including zero-value slices',()=>{
  for(let qty=1;qty<=24;qty++) for(let discount=0;discount<=17;discount++){
    const row={quantity_scaled:qty,gross_minor:17,discount_minor:discount,total_minor:17-discount,
      returned:0,usedNet:0,usedDiscount:0}
    while(row.returned<qty){
      const part=amount(row,1)
      row.returned++
      row.usedNet+=part.net
      row.usedDiscount+=part.discount
    }
    assert.equal(row.usedNet,17-discount)
    assert.equal(row.usedDiscount,discount)
  }
  assert.throws(()=>amount({quantity_scaled:2000,returned:0,gross_minor:Number.MAX_SAFE_INTEGER},2000),/AMOUNT_OVERFLOW/)
})
