import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { runMigrations } from '../src/main/database/migrate.ts'
import { createPolicy } from '../src/main/editionPolicy.ts'
import { createPermissionService } from '../src/main/services/permissionService.ts'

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

import { createSalesCartService } from '../src/main/services/salesCartService.ts'
import { revision,simulate } from '../docs/returns/reference.mjs'

const full={mode:'full'}
const partial=(originalItemId,quantityScaled)=>({mode:'partial',lines:[{originalItemId,quantityScaled}]})
const refund=amountMinor=>({method:'cash',amountMinor})
function shop(t,paid=150,customerId=1,free=false){
  const {db,file}=fixture(t)
  const state={status:'authenticated',user:{id:1,role:'admin'},mustChangePassword:false}
  const permissions=createPermissionService({getStateForAuthorization:()=>state},createPolicy(false,paid<150?'pro':'standard'))
  const sales=createSalesCartService(db,permissions)
  function sell(){
    const result=sales.postSale({lines:[{...cord,discountMinor:free?51:1},ring],discountMinor:0,
      expectedTotalMinor:free?100:150,customerId,payments:paid?[cash(paid)]:[]})
    assert.ok(result.ok,JSON.stringify(result))
    return result.data.saleId
  }
  const saleId=sell()
  const request=(selection,expectedReturnMinor,expectedRefundableMinor,refunds=[])=>({
    saleId,expected:revision(db,saleId),selection,expectedReturnMinor,expectedRefundableMinor,refunds,reason:'Exchange'
  })
  const post=(...args)=>simulate(db,permissions,request(...args))
  return {db,file,permissions,state,post,sell,...createReturnsRepository(db,permissions)}
}
function snapshot(db){
  return ['sales','payments','sale_items','stock_movements','customer_balances','sale_balances']
    .map(table=>db.prepare('SELECT * FROM '+table).all())
}

import { createReturnsRepository } from '../src/main/database/returnsRepository.ts'
const key={saleId:1}
function ok(r){assert.equal(r.ok,true,JSON.stringify(r));return r.data}
function fail(r,code){assert.deepEqual(r,{ok:false,code})}

test('number and ID agree, searches are exact and bound, snapshot stays private',t=>{
  const {db,getInvoice}=shop(t)
  const before=snapshot(db)
  const result=ok(getInvoice(key))
  assert.deepEqual(ok(getInvoice({invoiceNo:'  inv-000001  '})),result)
  for(const invoiceNo of ['INV-','INV-%',"' OR 1=1 --"]) fail(getInvoice({invoiceNo}),'NOT_FOUND')
  fail(getInvoice({saleId:20}),'NOT_FOUND')
  assert.deepEqual(result.revision,{lastItemId:2,lastPaymentId:1})
  assert.deepEqual(result.lines[0],{originalItemId:1,sku:'C',itemName:'Cord',unitCode:'m',decimalPlaces:3,
    unitPriceMinor:101,soldScaled:500,eligible:true,originalDiscountMinor:1,originalNetMinor:50,
    returnedScaled:0,remainingScaled:500,remainingNetMinor:50,remainingDiscountMinor:1})
  assert.doesNotMatch(JSON.stringify(result),/cost|منى|customerId|reference|userId/i)
  assert.deepEqual(snapshot(db),before)
})

test('reject ambiguous, malformed and executable search keys without invoking getters',t=>{
  const {getInvoice}=shop(t)
  let calls=0
  for(const bad of [null,{},[],{saleId:0},{saleId:1.1},{saleId:'1'},{saleId:2**53},{invoiceNo:'  '},
    {invoiceNo:'INV-000001\0x'},{...key,invoiceNo:'INV-000001'},new Proxy(key,{}),
    {get saleId(){calls++;return 1}}]) fail(getInvoice(bad),'INVALID_INPUT')
  fail(getInvoice(key,true),'INVALID_INPUT')
  assert.equal(calls,0)
})

test('partial returns preserve cumulative rounding, historical labels and original units',t=>{
  const {db,getInvoice,post}=shop(t)
  post(partial(1,250),25,25,[refund(10)])
  db.exec(`UPDATE product_variants SET sku='REPLACED',price_minor=42,cost_minor=3,is_active=0 WHERE id=1;
    UPDATE products SET name_en='New',is_active=0 WHERE id=1`)
  const r=ok(getInvoice(key))
  const l=r.lines[0]
  assert.deepEqual([l.itemName,l.sku,l.unitPriceMinor,l.returnedScaled,l.remainingScaled,
    l.remainingNetMinor,l.remainingDiscountMinor],['Cord','C',101,250,250,25,0])
  assert.deepEqual([r.netMinor,r.paidMinor,r.balanceMinor,r.refundDueMinor],[125,140,-15,15])
  assert.deepEqual(r.revision,{lastItemId:3,lastPaymentId:2})
  post(partial(1,250),25,40)
  const remaining=ok(getInvoice(key))
  assert.equal(remaining.eligible,true)
  assert.equal(remaining.lines[0].eligible,false)
  assert.equal(remaining.lines[1].eligible,true)
})

test('exhausted invoice remains visible for a pending refund and later settlement',t=>{
  const {post,getInvoice}=shop(t,150,null)
  post(full,150,150,[refund(20),card(30)])
  const r=ok(getInvoice(key))
  assert.equal(r.eligible,false)
  assert.ok(r.lines.every(l=>l.remainingScaled===0 && l.remainingNetMinor===0))
  assert.equal(r.refundDueMinor,100)
  post(undefined,undefined,100,[refund(100)])
  const settled=ok(getInvoice(key))
  assert.equal(settled.refundDueMinor,0)
  assert.equal(settled.revision.lastPaymentId,4)
})

test('unpaid sale and credit return reduce debt before refund entitlement',t=>{
  const {getInvoice,post}=shop(t,0)
  assert.equal(ok(getInvoice(key)).revision.lastPaymentId,0)
  post(partial(1,500),50,0)
  const r=ok(getInvoice(key))
  assert.deepEqual([r.netMinor,r.paidMinor,r.balanceMinor,r.refundDueMinor],[100,0,100,0])
})

test('fully discounted items still carry returnable physical quantity',t=>{
  const {getInvoice}=shop(t,100,1,true)
  const l=ok(getInvoice(key)).lines[0]
  assert.deepEqual([l.eligible,l.remainingNetMinor,l.remainingScaled],[true,0,500])
})

test('staff permissions and session replacement guard lookup and result release',t=>{
  const {db,state,permissions,getInvoice}=shop(t)
  state.user={id:2,role:'cashier'}
  fail(getInvoice(key),'FORBIDDEN')
  fail(getInvoice({saleId:999}),'FORBIDDEN')
  state.user={id:2,role:'manager'}
  ok(getInvoice(key))
  let checks=0
  const changing=createReturnsRepository(db,{...permissions,requireInvoice(id){
    const user=permissions.requireInvoice(id)
    return ++checks===2?{...user}:user
  }})
  fail(changing.getInvoice(key),'FORBIDDEN')
  state.status='locked'
  fail(getInvoice(key),'FORBIDDEN')
  assert.equal(db.isTransaction,false)
})

test('caller transaction stays open and an empty header cannot be returned',t=>{
  const {db,getInvoice}=shop(t)
  db.exec('BEGIN')
  fail(getInvoice(key),'BUSY')
  assert.equal(db.isTransaction,true)
  db.exec("ROLLBACK; INSERT INTO sales(invoice_no,user_id) VALUES('EMPTY',1)")
  fail(getInvoice({invoiceNo:'EMPTY'}),'NOT_RETURNABLE')
  assert.equal(db.isTransaction,false)
})

for(const [name,sql] of [
  ['movement','DROP TRIGGER stock_no_update; UPDATE stock_movements SET quantity_change_scaled=1 WHERE movement_type=\'customer_return\''],
  ['snapshot',"DROP TRIGGER items_no_update; UPDATE sale_items SET sku='BAD' WHERE id=3"],
  ['discount','DROP TRIGGER items_no_update; UPDATE sale_items SET discount_minor=0,gross_minor=25 WHERE id=3'],
  ['over-return','DROP TRIGGER items_no_update; UPDATE sale_items SET quantity_scaled=501 WHERE id=3'],
  ['overpayment','DROP TRIGGER payments_no_update; UPDATE payments SET amount_minor=151'],
  ['view','DROP VIEW sale_balances; CREATE VIEW sale_balances AS SELECT id sale_id,invoice_no,customer_id,999 net_minor,150 paid_minor,849 balance_minor FROM sales']
]) test('fail closed on corrupted '+name,t=>{
  const {db,getInvoice,post}=shop(t)
  post(partial(1,250),25,25)
  db.exec(sql)
  fail(getInvoice(key),'FAILED')
  assert.equal(db.isTransaction,false)
})

test('a displaced return cannot reopen the original or be claimed on a second invoice',t=>{
  const {db,sell,post,getInvoice}=shop(t)
  sell()
  post(partial(1,250),25,25)
  db.exec('DROP TRIGGER items_no_update; UPDATE sale_items SET sale_id=2 WHERE original_item_id=1')
  fail(getInvoice(key),'FAILED')
  fail(getInvoice({saleId:2}),'FAILED')
})

test('one snapshot per lookup even when a second connection commits between header and items',t=>{
  const {db,file,permissions,post}=shop(t)
  db.exec('PRAGMA journal_mode=WAL')
  const reader=new DatabaseSync(file)
  try {
    let changed=false
    const repo=createReturnsRepository(reader,{...permissions,requireInvoice(owner){
      if(!changed){
        changed=true
        post(partial(1,250),25,25)
      }
      return permissions.requireInvoice(owner)
    }})
    const first=ok(repo.getInvoice(key))
    assert.deepEqual([first.lines[0].returnedScaled,first.netMinor,first.revision.lastItemId],[0,150,2])
    const next=ok(repo.getInvoice(key))
    assert.deepEqual([next.lines[0].returnedScaled,next.netMinor,next.revision.lastItemId],[250,125,3])
  } finally {reader.close()}
})

function quote(repo,selection=full,saleId=1){
  const expected=ok(repo.getInvoice({saleId})).revision
  return ok(repo.quoteReturn({saleId,expected,selection}))
}

test('full quote is read-only and separates existing entitlement from new credit',t=>{
  const repo=shop(t)
  repo.post(partial(1,250),25,25,[refund(5)])
  const before=snapshot(repo.db)
  const q=quote(repo)
  assert.deepEqual(q.lines.map(l=>[l.originalItemId,l.quantityScaled,l.totalMinor,l.remainingScaled]),
    [[1,250,25,0],[2,1,100,0]])
  assert.deepEqual([q.returnMinor,q.previousRefundDueMinor,q.newRefundDueMinor,q.refundableMinor,
    q.debtReductionMinor,q.remainingDebtMinor,q.remainingNetMinor],[125,20,125,145,0,0,0])
  assert.deepEqual(snapshot(repo.db),before)
  assert.equal(repo.db.isTransaction,false)
})

test('several fractional quotes agree with SQLite and exhaust the exact original discount and net',t=>{
  const repo=shop(t)
  let net=0,discount=0,qty=0
  for(const n of [1,4,19,225,1,17,233]){
    const selection=partial(1,n)
    const q=quote(repo,selection)
    const l=q.lines[0]
    qty+=n
    discount+=l.discountMinor
    net+=l.totalMinor
    assert.equal(l.remainingScaled,500-qty)
    assert.equal(l.remainingNetMinor,50-net)
    assert.equal(l.remainingDiscountMinor,1-discount)
    repo.post(selection,q.returnMinor,q.refundableMinor)
    const actual=repo.db.prepare('SELECT gross_minor,discount_minor,total_minor FROM sale_items ORDER BY id DESC LIMIT 1').get()
    assert.deepEqual(Object.values(actual),[l.grossMinor,l.discountMinor,l.totalMinor])
  }
  assert.deepEqual([qty,net,discount],[500,50,1])
  assert.equal(quote(repo).returnMinor,100)
})

test('use the original invoice-wide discount share, even after a catalog price change',t=>{
  const repo=shop(t)
  const sales=createSalesCartService(repo.db,repo.permissions)
  const sale=ok(sales.postSale({lines:[cord,ring],customerId:null,discountMinor:30,
    expectedTotalMinor:121,payments:[cash(121)]}))
  repo.db.exec("UPDATE product_variants SET price_minor=9900 WHERE id=1")
  const q=quote(repo,partial(3,250),sale.saleId)
  assert.equal(sale.lines[0].discountMinor,10)
  assert.deepEqual([q.returnMinor,q.lines[0].discountMinor,q.lines[0].grossMinor,
    q.lines[0].remainingNetMinor,q.remainingNetMinor],[21,5,26,20,100])
})

for(const [paid,debtReduction,refundDue,remainingDebt] of [
  [0,100,0,50],[50,100,0,0],[80,70,30,0],[150,0,100,0]
]) test('debt-first allocation when paid amount is '+paid,t=>{
  const repo=shop(t,paid)
  const q=quote(repo,partial(2,1))
  assert.deepEqual([q.debtReductionMinor,q.newRefundDueMinor,q.remainingDebtMinor,q.remainingNetMinor],
    [debtReduction,refundDue,remainingDebt,50])
  assert.equal(q.returnMinor,q.debtReductionMinor+q.newRefundDueMinor)
  assert.equal(q.refundableMinor,refundDue)
})

test('fully discounted stock is eligible without generating a cash refund',t=>{
  const repo=shop(t,100,1,true)
  const q=quote(repo,partial(1,500))
  assert.deepEqual([q.returnMinor,q.refundableMinor,q.lines[0].discountMinor],[0,0,51])
})

test('new return and new refund each invalidate a previously captured revision',t=>{
  const repo=shop(t)
  const request={saleId:1,expected:ok(repo.getInvoice(key)).revision,selection:full}
  repo.post(partial(1,100),10,10)
  fail(repo.quoteReturn(request),'STALE_INVOICE')
  request.expected=ok(repo.getInvoice(key)).revision
  repo.post(undefined,undefined,10,[refund(5)])
  fail(repo.quoteReturn(request),'STALE_INVOICE')
  assert.equal(quote(repo).refundableMinor,145)
})

test('cannot quote foreign lines, return rows, exhausted stock, duplicates or excess quantities',t=>{
  const repo=shop(t)
  repo.sell()
  repo.post(partial(1,500),50,50)
  const run=selection=>repo.quoteReturn({saleId:1,selection,expected:ok(repo.getInvoice(key)).revision})
  for(const id of [1,3,5,999]) fail(run(partial(id,1)),'NOT_RETURNABLE')
  for(const n of [-1,0,2,1.2,NaN,Infinity,2**53,'1']) fail(run(partial(2,n)),'INVALID_QUANTITY')
  fail(run({mode:'partial',lines:Array(2).fill(partial(2,1).lines[0])}),'INVALID_INPUT')
  repo.post(full,100,150)
  fail(run(full),'NOT_RETURNABLE')
})

test('reject untrusted fields and accessors before reading a quote',t=>{
  const repo=shop(t)
  const req={saleId:1,selection:full,expected:ok(repo.getInvoice(key)).revision}
  let reads=0
  const accessor={originalItemId:1,get quantityScaled(){reads++;return 1}}
  for(const lines of [[],new Array(1),Array(101).fill(accessor),[accessor],[new Proxy(accessor,{})],
    [{originalItemId:1,quantityScaled:1,totalMinor:900}]]){
    fail(repo.quoteReturn({...req,selection:{mode:'partial',lines}}),'INVALID_INPUT')
  }
  for(const bad of [null,{...req,refunds:[]},{...req,expected:{lastItemId:1}},
    {...req,selection:{mode:'full',lines:[]}},{...req,selection:new Proxy(full,{})},
    {...req,get expected(){reads++;return req.expected}}]) fail(repo.quoteReturn(bad),'INVALID_INPUT')
  fail(repo.quoteReturn(req,1),'INVALID_INPUT')
  assert.equal(reads,0)
})

test('quote respects caller transactions, cashier restrictions and session replacement',t=>{
  const repo=shop(t)
  const req={saleId:1,expected:ok(repo.getInvoice(key)).revision,selection:full}
  repo.db.exec('BEGIN')
  fail(repo.quoteReturn(req),'BUSY')
  assert.equal(repo.db.isTransaction,true)
  repo.db.exec('ROLLBACK')
  let calls=0
  const guarded=createReturnsRepository(repo.db,{...repo.permissions,requirePermission(k){
    const actor=repo.permissions.requirePermission(k)
    return ++calls===2?{...actor}:actor
  }})
  fail(guarded.quoteReturn(req),'FORBIDDEN')
  repo.state.user={id:2,role:'cashier'}
  fail(repo.quoteReturn(req),'FORBIDDEN')
  repo.state.status='locked'
  fail(repo.quoteReturn(req),'FORBIDDEN')
})

function proposal(repo,selection=full){
  const q=quote(repo,selection)
  return {saleId:q.saleId,expected:q.revision,selection,reason:'  مقاس غير مناسب  ',
    expectedReturnMinor:q.returnMinor,expectedRefundableMinor:q.refundableMinor,refunds:[]}
}
function inventory(db){
  return db.prepare('SELECT quantity_scaled n FROM inventory_balances ORDER BY variant_id').all().map(r=>r.n)
}

test('post a partial return with historical values and the actual manager, then return the rest',t=>{
  const repo=shop(t)
  const {db,state}=repo
  const before=snapshot(db)
  db.exec(`INSERT INTO users(id,role_id,username,display_name,password_hash)
    SELECT 3,id,'manager','Manager','fixture' FROM roles WHERE code='manager';
    UPDATE product_variants SET sku='REPLACED',price_minor=500,cost_minor=99,is_active=0 WHERE id=1;
    UPDATE products SET name_en='Changed',is_active=0 WHERE id=1`)
  state.user={id:3,role:'manager'}
  const input=proposal(repo,partial(1,250))
  const result=ok(repo.postReturn(input))
  assert.deepEqual(result,{saleId:1,revision:{lastItemId:3,lastPaymentId:1},returnItemIds:[3],
    paymentIds:[],returnedMinor:25,refundedMinor:0,balanceMinor:-25})
  const row=db.prepare(`SELECT i.sale_id,i.original_item_id,i.sku,i.item_name,i.unit_code,i.unit_price_minor,
    i.unit_cost_minor,i.discount_minor,i.total_minor,m.movement_type,m.quantity_change_scaled,m.user_id,m.notes
    FROM sale_items i JOIN stock_movements m ON m.id=i.movement_id WHERE i.id=3`).get()
  assert.deepEqual(Object.values(row),[1,1,'C','Cord','m',101,50,1,25,'customer_return',250,3,'مقاس غير مناسب'])
  assert.deepEqual(inventory(db),[1250,1])
  fail(repo.postReturn(input),'STALE_INVOICE')
  const rest=ok(repo.postReturn(proposal(repo)))
  assert.equal(rest.returnedMinor,125)
  assert.deepEqual(inventory(db),[1500,2])
  assert.equal(ok(repo.getInvoice(key)).eligible,false)
  assert.equal(ok(repo.getInvoice(key)).refundDueMinor,150)
  const after=snapshot(db)
  for(let i=0;i<4;i++) assert.deepEqual(after[i].slice(0,before[i].length),before[i])
  assert.equal(after[0].length,1)
  assert.equal(after[1].length,1)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
})

test('credit returns cancel only the selected invoice debt and preserve unrelated debt',t=>{
  const repo=shop(t,70)
  repo.sell()
  const account=()=>repo.db.prepare('SELECT balance_minor n FROM customer_balances WHERE customer_id=1').get().n
  assert.equal(account(),160)
  assert.equal(ok(repo.postReturn(proposal(repo,partial(1,500)))).balanceMinor,30)
  assert.equal(account(),110)
  assert.equal(ok(repo.postReturn(proposal(repo))).balanceMinor,-70)
  assert.equal(account(),10)
  assert.equal(ok(repo.getInvoice({saleId:2})).balanceMinor,80)
})

test('fully discounted stock is restored once with no new payout',t=>{
  const repo=shop(t,100,1,true)
  const result=ok(repo.postReturn(proposal(repo,partial(1,500))))
  assert.equal(result.returnedMinor,0)
  assert.equal(result.balanceMinor,0)
  assert.deepEqual(inventory(repo.db),[1500,1])
})

test('reason, employee identity, quote amounts and payout boundary are enforced',t=>{
  const repo=shop(t)
  const req=proposal(repo)
  const before=snapshot(repo.db)
  let reads=0
  for(const reason of [null,1,'','  ','\u200b','\u0301','a\nb','x'.repeat(501)]){
    fail(repo.postReturn({...req,reason}),'INVALID_INPUT')
  }
  for(const bad of [{...req,userId:2},{...req,get reason(){reads++;return 'x'}}, {...req,expectedReturnMinor:-1}]){
    fail(repo.postReturn(bad),'INVALID_INPUT')
  }
  fail(repo.postReturn({...req,refunds:[refund(151)]}),'INVALID_REFUND')
  fail(repo.postReturn({...req,expectedRefundableMinor:0}),'STALE_INVOICE')
  fail(repo.postReturn({...req,expectedReturnMinor:0}),'STALE_INVOICE')
  assert.equal(reads,0)
  assert.deepEqual(snapshot(repo.db),before)
})

test('two connections serialize a competing fractional return and reject the stale retry',t=>{
  const repo=shop(t,150,null)
  const input=proposal(repo,partial(1,100))
  const b=new DatabaseSync(repo.file)
  try {
    b.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0')
    const other=createReturnsRepository(b,repo.permissions)
    let racing
    const first=createReturnsRepository(repo.db,{...repo.permissions,requireInvoice(id){
      if(!racing) racing=other.postReturn(input)
      return repo.permissions.requireInvoice(id)
    }})
    ok(first.postReturn(input))
    fail(racing,'BUSY')
    fail(other.postReturn(input),'STALE_INVOICE')
    assert.deepEqual(inventory(b),[1100,1])
    assert.equal(b.prepare("SELECT count(*) n FROM stock_movements WHERE movement_type='customer_return'").get().n,1)
  } finally {b.close()}
})

test('payment-only revision changes invalidate the pending return request',t=>{
  const repo=shop(t)
  ok(repo.postReturn(proposal(repo,partial(1,250))))
  const input=proposal(repo)
  repo.post(undefined,undefined,25,[refund(10)])
  const before=snapshot(repo.db)
  fail(repo.postReturn(input),'STALE_INVOICE')
  assert.deepEqual(snapshot(repo.db),before)
})

test('session loss before commit rolls back, and unauthorized actors cannot write',t=>{
  const repo=shop(t)
  const req=proposal(repo)
  const before=snapshot(repo.db)
  let calls=0
  const protectedRepo=createReturnsRepository(repo.db,{...repo.permissions,requirePermission(k){
    if(++calls===3) repo.state.status='locked'
    return repo.permissions.requirePermission(k)
  }})
  fail(protectedRepo.postReturn(req),'FORBIDDEN')
  assert.equal(calls,3)
  repo.state.status='authenticated'
  repo.state.user={id:2,role:'cashier'}
  fail(repo.postReturn(req),'FORBIDDEN')
  assert.deepEqual(snapshot(repo.db),before)
})

for(const [name,sql] of [
  ['second line',`CREATE TRIGGER reject_write BEFORE INSERT ON sale_items WHEN NEW.original_item_id=2
    BEGIN SELECT RAISE(ABORT,'forced'); END`],
  ['unexpected stock change',`CREATE TRIGGER reject_write AFTER INSERT ON sale_items BEGIN
    INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled,notes)
    VALUES(1,1,'adjustment',1,'unexpected'); END`],
  ['deferred commit failure',`CREATE TABLE probe(n INTEGER REFERENCES sales(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER reject_write AFTER INSERT ON sale_items BEGIN INSERT INTO probe VALUES(-1); END`]
]) test('rollback and clean retry after '+name,t=>{
  const repo=shop(t)
  const req=proposal(repo)
  const before=snapshot(repo.db)
  repo.db.exec(sql)
  fail(repo.postReturn(req),'FAILED')
  assert.equal(repo.db.isTransaction,false)
  assert.deepEqual(snapshot(repo.db),before)
  repo.db.exec('DROP TRIGGER reject_write')
  ok(repo.postReturn(req))
  assert.deepEqual(inventory(repo.db),[1500,2])
})

test('return writer never ends a caller transaction',t=>{
  const repo=shop(t)
  const req=proposal(repo)
  repo.db.exec('BEGIN IMMEDIATE')
  fail(repo.postReturn(req),'BUSY')
  assert.equal(repo.db.isTransaction,true)
  repo.db.exec('ROLLBACK')
})

function settlement(repo,refunds,saleId=1){
  const invoice=ok(repo.getInvoice({saleId}))
  return {saleId,expected:invoice.revision,expectedRefundableMinor:invoice.refundDueMinor,refunds}
}

for(const method of ['cash','card','transfer','wallet']) test('immediate full '+method+' refund on a walk-in sale',t=>{
  const repo=shop(t,150,null)
  const result=ok(repo.postReturn({...proposal(repo),refunds:[{method,amountMinor:150}]}))
  assert.deepEqual([result.returnedMinor,result.refundedMinor,result.balanceMinor],[150,150,0])
  assert.deepEqual(result.paymentIds,[2])
  assert.equal(result.revision.lastPaymentId,2)
  assert.deepEqual(inventory(repo.db),[1500,2])
  assert.equal(ok(repo.getInvoice(key)).paidMinor,0)
  fail(repo.postRefund(settlement(repo,[refund(1)])),'INVALID_REFUND')
})

test('split refund with all methods, partial settlement, employee attribution and no second stock change',t=>{
  const repo=shop(t)
  repo.db.exec("INSERT INTO users(id,role_id,username,display_name,password_hash) SELECT 3,id,'boss','Manager','test' FROM roles WHERE code='manager'")
  repo.state.user={id:3,role:'manager'}
  const refunds=[refund(10),{...card(20),reference:' TX-1 '},
    {method:'transfer',amountMinor:30,reference:'BANK-5'},{method:'wallet',amountMinor:40,reference:'محفظة-١'}]
  const result=ok(repo.postReturn({...proposal(repo),refunds}))
  assert.deepEqual(result.paymentIds,[2,3,4,5])
  assert.equal(result.balanceMinor,-50)
  const before=snapshot(repo.db)
  assert.deepEqual(repo.db.prepare("SELECT user_id,method,amount_minor,reference FROM payments WHERE direction='refund' ORDER BY id")
    .all().map(row=>Object.values(row)),[[3,'cash',10,null],[3,'card',20,'TX-1'],
      [3,'transfer',30,'BANK-5'],[3,'wallet',40,'محفظة-١']])
  const partialPayment=settlement(repo,[refund(5),card(10)])
  const next=ok(repo.postRefund(partialPayment))
  assert.deepEqual([next.returnItemIds,next.returnedMinor,next.refundedMinor,next.balanceMinor],[[],0,15,-35])
  fail(repo.postRefund(partialPayment),'STALE_INVOICE')
  assert.equal(ok(repo.postRefund(settlement(repo,[refund(35)]))).balanceMinor,0)
  const after=snapshot(repo.db)
  for(const index of [0,2,3]) assert.deepEqual(after[index],before[index])
  assert.equal(after[5][0].balance_minor,0)
})

test('previous entitlement is included once and settlement cannot consume another invoice balance',t=>{
  const repo=shop(t,70)
  repo.sell()
  ok(repo.postReturn(proposal(repo,partial(2,1))))
  const next=proposal(repo)
  assert.equal(next.expectedRefundableMinor,70)
  fail(repo.postReturn({...next,refunds:[refund(60),card(11)]}),'INVALID_REFUND')
  ok(repo.postReturn({...next,refunds:[refund(60)]}))
  fail(repo.postRefund(settlement(repo,[refund(10)],2)),'INVALID_REFUND')
  ok(repo.postRefund(settlement(repo,[refund(10)])))
  assert.equal(ok(repo.getInvoice({saleId:2})).balanceMinor,80)
  assert.equal(repo.db.prepare('SELECT balance_minor b FROM customer_balances').get().b,80)
})

test('unpaid credit cannot generate cash and a return first offsets outstanding debt',t=>{
  for(const paid of [0,70]){
    const repo=shop(t,paid)
    const input=proposal(repo)
    const before=snapshot(repo.db)
    fail(repo.postReturn({...input,refunds:[refund(paid+1)]}),'INVALID_REFUND')
    assert.deepEqual(snapshot(repo.db),before)
    const done=ok(repo.postReturn({...input,refunds:paid?[card(paid)]:[]}))
    assert.equal(done.balanceMinor,0)
    assert.equal(done.refundedMinor,paid)
  }
})

test('refund validation rejects unsafe amounts, hidden fields, invalid references and excessive splits',t=>{
  const repo=shop(t)
  ok(repo.postReturn(proposal(repo)))
  const req=settlement(repo,[])
  const before=snapshot(repo.db)
  let reads=0
  const accessor={method:'cash',get amountMinor(){reads++;return 1}}
  for(const refunds of [[],null,{},new Array(1),Array(11).fill(card(1)),[accessor],[new Proxy(card(1),{})],
    [null],[{method:'other',amountMinor:1}],[{...refund(1),reference:'bad'}],[cash(100)],
    [{...card(1),pin:'secret'}],[refund(149),card(2)],[refund(1),card(Number.MAX_SAFE_INTEGER)],
    ...[0,-1,0.1,'1',NaN,Infinity,2**53].map(n=>[refund(n)]),
    ...['','  ','x\ny','4111 1111 1111 1111','x'.repeat(101),null,5].map(reference=>[{...card(1),reference}])]){
    fail(repo.postRefund({...req,refunds}),'INVALID_REFUND')
  }
  fail(repo.postRefund({...req,refunds:[card(1)],userId:3}),'INVALID_INPUT')
  fail(repo.postRefund({...req,refunds:[card(1)],expectedRefundableMinor:1}),'STALE_INVOICE')
  assert.equal(reads,0)
  assert.deepEqual(snapshot(repo.db),before)
  assert.equal(ok(repo.postRefund({...req,refunds:Array(10).fill(refund(1))})).refundedMinor,10)
})

for(const immediate of [true,false]) test('second payment failure rolls back '+(immediate?'return and payouts':'pending settlement'),t=>{
  const repo=shop(t)
  if(!immediate) ok(repo.postReturn(proposal(repo)))
  const refunds=[refund(10),card(140)]
  const req=immediate?{...proposal(repo),refunds}:settlement(repo,refunds)
  const post=immediate?repo.postReturn:repo.postRefund
  const before=snapshot(repo.db)
  repo.db.exec("CREATE TRIGGER deny_card AFTER INSERT ON payments WHEN NEW.method='card' BEGIN SELECT RAISE(ABORT,'fail'); END")
  fail(post(req),'FAILED')
  assert.equal(repo.db.isTransaction,false)
  assert.deepEqual(snapshot(repo.db),before)
  repo.db.exec('DROP TRIGGER deny_card')
  assert.equal(ok(post(req)).balanceMinor,0)
})

test('concurrent payout requests cannot refund the same outstanding amount twice',t=>{
  const repo=shop(t)
  ok(repo.postReturn(proposal(repo)))
  const req=settlement(repo,[refund(75)])
  const b=new DatabaseSync(repo.file)
  try {
    b.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0')
    const other=createReturnsRepository(b,repo.permissions)
    let race
    const first=createReturnsRepository(repo.db,{...repo.permissions,requireInvoice(id){
      if(!race) race=other.postRefund(req)
      return repo.permissions.requireInvoice(id)
    }})
    ok(first.postRefund(req))
    fail(race,'BUSY')
    fail(other.postRefund(req),'STALE_INVOICE')
    assert.equal(ok(other.getInvoice(key)).refundDueMinor,75)
  } finally {b.close()}
})

test('session revocation, cashier access and unexpected ledger changes cannot settle pending funds',t=>{
  const repo=shop(t)
  ok(repo.postReturn(proposal(repo)))
  const before=snapshot(repo.db)
  const req=settlement(repo,[refund(150)])
  repo.db.exec(`CREATE TRIGGER extra AFTER INSERT ON payments BEGIN
    INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled,notes)
    VALUES(1,1,'adjustment',1,'unexpected'); END`)
  fail(repo.postRefund(req),'FAILED')
  repo.db.exec('DROP TRIGGER extra')
  let checks=0
  const revoked=createReturnsRepository(repo.db,{...repo.permissions,requirePermission(k){
    if(++checks===3) repo.state.status='locked'
    return repo.permissions.requirePermission(k)
  }})
  fail(revoked.postRefund(req),'FORBIDDEN')
  repo.state.status='authenticated'
  repo.state.user={id:2,role:'cashier'}
  fail(repo.postRefund(req),'FORBIDDEN')
  assert.deepEqual(snapshot(repo.db),before)
})

function historyFixture(t){
  const repo=shop(t)
  ok(repo.postReturn({...proposal(repo),refunds:[refund(10),{...card(20),reference:'PRIVATE-123'}]}))
  repo.db.exec("INSERT INTO users(id,role_id,username,display_name,password_hash) SELECT 3,id,'boss','Manager','test' FROM roles WHERE code='manager'")
  repo.state.user={id:3,role:'manager'}
  ok(repo.postRefund(settlement(repo,[{method:'wallet',amountMinor:40}])))
  return repo
}

test('history shows original snapshots, reasons, separate employees and current totals once',t=>{
  const repo=historyFixture(t)
  repo.db.exec("UPDATE products SET name_en='Replacement' WHERE id=1; UPDATE product_variants SET sku='NEW' WHERE id=1")
  const before=snapshot(repo.db)
  const page=ok(repo.listHistory())
  assert.equal(page.items.length,5)
  assert.deepEqual(page.invoices,[{saleId:1,invoiceNo:'INV-000001',returnedMinor:150,refundedMinor:70,
    balanceMinor:-80,refundDueMinor:80}])
  const line=page.items.find(i=>i.kind==='return' && i.originalItemId===1)
  assert.deepEqual([line.sku,line.itemName,line.employeeName,line.employeeId,line.reason,line.quantityScaled,
    line.unitCode,line.decimalPlaces,line.discountMinor,line.totalMinor],['C','Cord','Owner',1,'مقاس غير مناسب',500,'m',3,1,50])
  const wallet=page.items.find(i=>i.method==='wallet')
  assert.deepEqual([wallet.employeeId,wallet.employeeName,wallet.amountMinor],[3,'Manager',40])
  assert.ok(page.items.every(i=>i.invoiceNo==='INV-000001' && i.saleId===1))
  assert.doesNotMatch(JSON.stringify(page),/PRIVATE|reference|password|cost|منى|customerId/i)
  assert.deepEqual(snapshot(repo.db),before)
})

test('filter by invoice ID, exact number, employee and event kind without losing invoice context',t=>{
  const repo=historyFixture(t)
  const {listHistory}=repo
  const page=ok(listHistory({invoice:{invoiceNo:' inv-000001 '},employeeId:3,kind:'refund'}))
  assert.equal(page.items.length,1)
  assert.equal(page.items[0].method,'wallet')
  assert.equal(page.invoices[0].refundedMinor,70)
  assert.equal(ok(listHistory({invoice:key,kind:'return'})).items.length,2)
  assert.equal(ok(listHistory({kind:'refund',employeeId:1})).items.length,2)
  for(const invoice of [{saleId:2},{invoiceNo:'INV-%'},{invoiceNo:"' OR 1=1 --"}]){
    assert.deepEqual(ok(listHistory({invoice})),{items:[],invoices:[],more:false,nextCursor:null})
  }
})

test('inclusive UTC dates select event dates with midnight, leap day and end of day',t=>{
  const repo=historyFixture(t)
  // Only edit timestamps in this disposable fixture.
  repo.db.exec(`DROP TRIGGER items_no_update; DROP TRIGGER payments_no_update;
    UPDATE sale_items SET created_at='2024-02-28 23:59:59' WHERE original_item_id IS NOT NULL;
    UPDATE payments SET created_at=CASE id WHEN 2 THEN '2024-02-29 00:00:00'
      WHEN 3 THEN '2024-02-29 23:59:59' ELSE '2024-03-01 00:00:00' END WHERE direction='refund'`)
  assert.deepEqual(ok(repo.listHistory({from:'2024-02-29',to:'2024-02-29'})).items.map(i=>i.id),[3,2])
  assert.equal(ok(repo.listHistory({to:'2024-02-28'})).items.length,2)
  assert.equal(ok(repo.listHistory({from:'2024-03-01'})).items.length,1)
})

test('cursor handles tied timestamps, overlapping IDs and new payouts during traversal',t=>{
  const repo=historyFixture(t)
  repo.db.exec(`DROP TRIGGER items_no_update; DROP TRIGGER payments_no_update;
    UPDATE sale_items SET created_at='2024-06-01 10:00:00';
    UPDATE payments SET created_at='2024-06-01 10:00:00'`)
  const all=ok(repo.listHistory())
  const keyOf=i=>i.kind+'-'+i.id
  const expected=all.items.map(keyOf)
  assert.deepEqual(expected,['refund-4','refund-3','refund-2','return-4','return-3'])
  let page=ok(repo.listHistory({limit:1}))
  const seen=page.items.map(keyOf)
  fail(repo.listHistory({cursor:page.nextCursor,kind:'return'}),'INVALID_INPUT')
  ok(repo.postRefund(settlement(repo,[refund(80)])))
  // Simulate a later insert with an earlier clock value.
  repo.db.exec("UPDATE payments SET created_at='2024-05-01 00:00:00' WHERE id=5")
  while(page.more){
    page=ok(repo.listHistory({limit:2,cursor:page.nextCursor}))
    seen.push(...page.items.map(keyOf))
    assert.ok(seen.length<=5)
    assert.equal(page.invoices[0].refundDueMinor,0)
  }
  assert.deepEqual(seen,expected)
  assert.equal(page.nextCursor,null)
  assert.equal(ok(repo.listHistory()).items.length,6)
})

test('history distinguishes unpaid credit from pending refunds and excludes normal sales',t=>{
  const repo=shop(t,70)
  assert.deepEqual(ok(repo.listHistory()).items,[])
  repo.sell()
  ok(repo.postReturn(proposal(repo,partial(1,500))))
  assert.deepEqual(ok(repo.listHistory()).invoices,[{saleId:1,invoiceNo:'INV-000001',returnedMinor:50,
    refundedMinor:0,balanceMinor:30,refundDueMinor:0}])
  ok(repo.postReturn(proposal(repo)))
  assert.equal(ok(repo.listHistory()).invoices[0].refundDueMinor,70)
})

test('history rejects unsafe filter objects and malformed cursors',t=>{
  const {listHistory}=historyFixture(t)
  let calls=0
  const cursor=ok(listHistory({limit:1})).nextCursor
  for(const input of [null,[],{limit:101},{limit:0},{limit:1.5},{employeeId:-1},{kind:'receipt'},
    {from:'2023-02-29'},{from:'2024-04-31'},{to:'2025-01-01',from:'2025-01-02'},
    {invoice:{saleId:1,invoiceNo:'X'}},{cursor:null},{cursor:{...cursor,id:0}},
    {cursor:{...cursor,createdAt:'2024-06-01 24:00:00'}},{cursor:{...cursor,maxPaymentId:-1}},
    {get limit(){calls++;return 1}},new Proxy({},{}),{userId:1}]){
    fail(listHistory(input),'INVALID_INPUT')
  }
  assert.equal(calls,0)
})

test('history checks session, permission and transaction ownership even for empty lists',t=>{
  const repo=shop(t)
  repo.db.exec('BEGIN')
  fail(repo.listHistory(),'BUSY')
  assert.equal(repo.db.isTransaction,true)
  repo.db.exec('ROLLBACK')
  let count=0
  const guarded=createReturnsRepository(repo.db,{...repo.permissions,requirePermission(k){
    const user=repo.permissions.requirePermission(k)
    return k==='invoices.all' && ++count===2?{...user}:user
  }})
  fail(guarded.listHistory(),'FORBIDDEN')
  repo.state.user={id:2,role:'cashier'}
  fail(repo.listHistory(),'FORBIDDEN')
  repo.state.status='locked'
  fail(repo.listHistory(),'FORBIDDEN')
})

test('history rejects corrupt return links',t=>{
  const repo=historyFixture(t)
  repo.db.exec("DROP TRIGGER items_no_update; UPDATE sale_items SET sku='BAD' WHERE id=3")
  fail(repo.listHistory(),'FAILED')
  assert.equal(repo.db.isTransaction,false)
})
