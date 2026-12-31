import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { runMigrations } from '../src/main/database/migrate.ts'
import { createSalesCartService } from '../src/main/services/salesCartService.ts'
import { createPermissionService } from '../src/main/services/permissionService.ts'
import { createPolicy } from '../src/main/editionPolicy.ts'
import { createAuthService } from '../src/main/services/authService.ts'
import { hashPassword } from '../src/main/services/passwordService.ts'

const empty={customerId:null,lines:[],discountMinor:0}
const scan={mode:'barcode',barcode:'00123\r\n'}
const sku={mode:'sku',sku:'rg-a'}
const source=variantId=>({mode:'variant',variantId})
const line={variantId:1,quantityScaled:1,expectedPriceMinor:100,discountMinor:0}
const cart={...empty,lines:[line]}
function ok(r){assert.equal(r.ok,true,JSON.stringify(r));return r.data}
function fail(r,code){assert.deepEqual(r,{ok:false,code})}
function fixture(t,edition='standard'){
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  db.exec('PRAGMA foreign_keys=ON')
  runMigrations(db)
  db.exec(`INSERT INTO users(id,role_id,username,display_name,password_hash)
    SELECT 1,id,'clerk','Clerk','fixture' FROM roles WHERE code='cashier';
    INSERT INTO categories(id,name_en) VALUES(1,'Accessories');
    INSERT INTO products(id,category_id,name_ar,name_en) VALUES(1,1,'خاتم','Ring'),(2,NULL,NULL,'Cord');
    INSERT INTO product_variants(id,product_id,unit_id,name_en,sku,barcode,cost_minor,price_minor)
      VALUES(1,1,(SELECT id FROM units WHERE code='pcs'),'Silver','RG-A','00123',30,100),
        (2,1,(SELECT id FROM units WHERE code='pcs'),'Gold','RG-B','AbC',60,150),
        (3,2,(SELECT id FROM units WHERE code='m'),NULL,'CORD','RG-A',90,200);
    INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled)
      VALUES(1,1,'opening',3),(2,1,'opening',1),(3,1,'opening',1250);
    INSERT INTO customers(name) VALUES('Ali')`)
  const state={status:'authenticated',user:{id:1,role:'cashier'},mustChangePassword:false}
  const policy=createPolicy(edition==='standard',edition)
  const features={...policy.info.features}
  const permissions=createPermissionService({getStateForAuthorization:()=>state},{...policy,info:{...policy.info,features}})
  return {db,state,features,permissions,s:createSalesCartService(db,permissions)}
}

test('scanner terminators, leading zeros, exact case and separate SKU namespace',t=>{
  const {s}=fixture(t)
  for(const suffix of ['','\r','\n','\r\n','\t']) {
    assert.deepEqual(ok(s.resolveProduct({...scan,barcode:'00123'+suffix})),ok(s.resolveProduct(sku)))
  }
  for(const barcode of ['123','abc','rg-a',"' OR 1=1 --"]) fail(s.resolveProduct({...scan,barcode}),'NOT_FOUND')
  assert.equal(ok(s.resolveProduct({...scan,barcode:'AbC'})).variantName.nameEn,'Gold')
  assert.equal(ok(s.resolveProduct({...scan,barcode:'RG-A'})).variantId,3)
  assert.equal(ok(s.resolveProduct(sku)).variantId,1)
  fail(s.resolveProduct({...scan,barcode:'00123\n00123'}),'INVALID_INPUT')
})

test('repeated scans merge by variant ID without mutating callers or writing stock',t=>{
  const {s,db}=fixture(t)
  const initial=ok(s.addItem(empty,scan))
  assert.deepEqual(initial.cart,cart)
  const second=ok(s.addItem(initial.cart,sku,'٢'))
  assert.equal(second.cart.lines[0].quantityScaled,3)
  assert.deepEqual(initial.cart,cart)
  fail(s.addItem(second.cart,scan),'INSUFFICIENT_STOCK')
  const mixed=ok(s.addItem(second.cart,source(2)))
  assert.deepEqual(mixed.items.map(v=>v.variantId),[1,2])
  assert.deepEqual(ok(s.validateCart(mixed.cart)),mixed)
  assert.equal(db.prepare('SELECT count(*) n FROM stock_movements').get().n,3)
  assert.equal(db.prepare('SELECT count(*) n FROM sales').get().n,0)
})

test('fractional units require exact typed quantities and enforce combined stock',t=>{
  const {s}=fixture(t)
  const cord=source(3)
  for(const q of [undefined,'','0','-1','1.0001','1e1','0.0',0.5]) fail(s.addItem(empty,cord,q),'INVALID_QUANTITY')
  fail(s.addItem(empty,scan,'1.5'),'INVALID_QUANTITY')
  const first=ok(s.addItem(empty,cord,'٠٫٧٥٠'))
  const next=ok(s.addItem(first.cart,cord,'۰.۵'))
  assert.equal(next.cart.lines[0].quantityScaled,1250)
  fail(s.addItem(next.cart,cord,'0.001'),'INSUFFICIENT_STOCK')
  fail(s.addItem(cart,scan,String(Number.MAX_SAFE_INTEGER)),'INVALID_QUANTITY')
})

test('strict structure rejects duplicates, forged fields, sparse arrays and accessors',t=>{
  const {s}=fixture(t)
  fail(s.validateCart({...cart,lines:[line,line]}),'DUPLICATE_VARIANT')
  let accessed=false
  const getter={...line,get variantId(){accessed=true}}
  for(const bad of [null,empty,{...cart,actorId:1},{...cart,lines:new Array(1)},
      {...cart,lines:[getter]},{...cart,lines:[{...line,costMinor:0}]},
      {...cart,lines:Array(101).fill(line)},new Proxy(cart,{})]) fail(s.validateCart(bad),'INVALID_INPUT')
  for(const invalid of [null,{},source(0),{...sku,role:'admin'},{get mode(){accessed=true}}, {...scan,barcode:123}]) {
    fail(s.resolveProduct(invalid),'INVALID_INPUT')
  }
  assert.equal(accessed,false)
  for(const quantityScaled of [0,-1,1.5,NaN,2**53,'1']) {
    fail(s.validateCart({...cart,lines:[{...line,quantityScaled}]}),'INVALID_QUANTITY')
  }
  fail(s.addItem(empty,sku,'1',true),'INVALID_INPUT')
  fail(s.validateCart({...cart,discountMinor:1}),'FORBIDDEN')
})

test('every line is rechecked after price, stock or customer changes',t=>{
  const {db,s}=fixture(t)
  db.exec('UPDATE product_variants SET price_minor=120 WHERE id=1')
  fail(s.validateCart(cart),'PRICE_CHANGED')
  fail(s.addItem(cart,source(2)),'PRICE_CHANGED')
  db.exec("UPDATE product_variants SET price_minor=100 WHERE id=1; UPDATE customers SET is_active=0")
  fail(s.validateCart({...cart,customerId:1}),'NOT_FOUND')
  db.exec("INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled,notes) VALUES(1,1,'damage',-3,'broken')")
  assert.equal(ok(s.resolveProduct(scan)).available,false)
  fail(s.validateCart(cart),'INSUFFICIENT_STOCK')
})

for(const [table,condition] of [['products','id=1'],['product_variants','id=1'],['categories','id=1'],['units',"code='pcs'"]]){
  test('inactive '+table+' cannot be selected by any path',t=>{
    const {db,s}=fixture(t)
    db.exec('UPDATE '+table+' SET is_active=0 WHERE '+condition)
    for(const code of [sku,scan,source(1)]) fail(s.resolveProduct(code),'NOT_FOUND')
    fail(s.validateCart(cart),'NOT_FOUND')
  })
}

for (const edition of ['standard','pro']) test(edition+' allowlisted projections and feature enforcement',t=>{
  const {s,state,features}=fixture(t,edition)
  const item=ok(s.resolveProduct(scan))
  assert.deepEqual(Object.keys(item).sort(),['available','barcode','priceMinor','productName','sku','unit','variantId','variantName'])
  assert.deepEqual(ok(s.validateCart(cart)).items,[item])
  for(const key of ['sales','products','inventory','variants','units','barcodes']) {
    features[key]=false
    fail(s.addItem(empty,scan),'FORBIDDEN')
    features[key]=true
  }
  features.customers=false
  fail(s.validateCart({...cart,customerId:1}),'FORBIDDEN')
  ok(s.validateCart(cart))
  state.mustChangePassword=true
  fail(s.resolveProduct(sku),'FORBIDDEN')
})

test('live login and lock, session replacement and transaction ownership',async t=>{
  const {db}=fixture(t)
  const password='fixture-only cart password'
  db.prepare('UPDATE users SET password_hash=?').run(await hashPassword(password))
  const auth=createAuthService(db)
  try {
    const permissions=createPermissionService(auth,createPolicy(true))
    const s=createSalesCartService(db,permissions)
    fail(s.resolveProduct(scan),'FORBIDDEN')
    ok(await auth.login({username:'clerk',password}))
    ok(s.validateCart(cart))
    let checks=0
    const changing=createSalesCartService(db,{requirePermission(key){
      const user=permissions.requirePermission(key)
      return ++checks>2?{...user}:user
    }})
    fail(changing.validateCart(cart),'FORBIDDEN')
    db.exec('BEGIN')
    fail(s.validateCart(cart),'BUSY')
    assert.equal(db.isTransaction,true)
    db.exec('ROLLBACK')
    ok(withCheckoutStock(db,permissions,cart,100,invoice(db)))
    await auth.lock()
    fail(withCheckoutStock(db,permissions,cart,100,invoice(db)),'FORBIDDEN')
    fail(s.addItem(empty,sku),'FORBIDDEN')
  } finally {auth.dispose()}
})

function discounted(s,discountMinor=30) {
  const lines=[{...line,discountMinor:10},{...line,variantId:2,expectedPriceMinor:150,discountMinor:30}]
  return s.quoteSale({...empty,lines,discountMinor})
}

for(const edition of ['standard','pro']) test(edition+' quotes enforce discount rights across all cart operations',t=>{
  const {s,state}=fixture(t,edition)
  assert.equal(ok(s.quoteSale(cart)).totalMinor,100)
  for(const request of [{...cart,discountMinor:1},{...cart,lines:[{...line,discountMinor:1}]}]){
    fail(s.quoteSale(request),'FORBIDDEN')
    fail(s.validateCart(request),'FORBIDDEN')
    fail(s.addItem(request,scan),'FORBIDDEN')
    for(const role of ['admin','manager']){
      state.user.role=role
      assert.equal(ok(s.quoteSale(request)).totalMinor,99)
      assert.equal(ok(s.addItem(request,scan)).cart.lines[0].quantityScaled,2)
    }
    state.user.role='cashier'
  }
  fail(s.quoteSale(cart,true),'INVALID_INPUT')
  fail(s.quoteSale({...cart,allowDiscount:true}),'INVALID_INPUT')
})

test('round once on merged fractional quantity and use the exact stored price',t=>{
  const {s,db}=fixture(t)
  db.exec('UPDATE product_variants SET price_minor=101 WHERE id=3')
  const first=ok(s.addItem(empty,source(3),'٠٫٥')).cart
  const quote=ok(s.quoteSale(first))
  assert.deepEqual(quote,{customerId:null,grossMinor:51,discountMinor:0,totalMinor:51,lines:[
    {variantId:3,sku:'CORD',itemName:'Cord',unitCode:'m',quantityScaled:500,
      unitPriceMinor:101,grossMinor:51,discountMinor:0,totalMinor:51}
  ]})
  const merged=ok(s.addItem(first,source(3),'0.500')).cart
  assert.equal(ok(s.quoteSale(merged)).totalMinor,101)
  for(const [q,total] of [[499,50],[500,51],[501,51],[1250,126]]) {
    assert.equal(ok(s.quoteSale({...first,lines:[{...first.lines[0],quantityScaled:q}]})).totalMinor,total)
  }
  db.exec('UPDATE product_variants SET price_minor=105 WHERE id=3')
  fail(s.quoteSale(first),'PRICE_CHANGED')
})

test('fixed line discount is applied once and invoice shares use the remaining amounts',t=>{
  const {s,state,db}=fixture(t)
  state.user.role='manager'
  const q=ok(discounted(s))
  assert.deepEqual([q.grossMinor,q.discountMinor,q.totalMinor],[250,70,180])
  assert.deepEqual(q.lines.map(l=>[l.itemName,l.discountMinor,l.totalMinor]),[
    ['خاتم / Silver',23,77],['خاتم / Gold',47,103]])
  const repeated=ok(s.addItem({...cart,lines:[{...line,discountMinor:10}]},scan))
  assert.equal(ok(s.quoteSale(repeated.cart)).totalMinor,190)
  assert.equal(db.prepare('SELECT count(*) n FROM sales').get().n,0)
  assert.equal(db.prepare('SELECT count(*) n FROM stock_movements').get().n,3)
})

test('every discount conserves minor units, including ties, zero weights and full discounts',t=>{
  const {s,state}=fixture(t)
  state.user.role='admin'
  const lines=[line,{...line,variantId:2,expectedPriceMinor:150,discountMinor:50},
    {...line,variantId:3,expectedPriceMinor:200,quantityScaled:500,discountMinor:100}]
  for(let d=0;d<=200;d++){
    const input={...empty,lines,discountMinor:d}
    const quote=ok(s.quoteSale(input))
    assert.deepEqual(quote.lines,ok(s.quoteSale({...input,lines:[...lines].reverse()})).lines.reverse())
    assert.equal(quote.totalMinor,200-d)
    assert.equal(quote.lines.reduce((sum,l)=>sum+l.totalMinor,0),200-d)
    assert.equal(quote.lines[0].discountMinor,Math.ceil(d/2))
    assert.equal(quote.lines[2].totalMinor,0)
  }
  assert.equal(ok(s.quoteSale({...cart,lines:[{...line,discountMinor:100}]})).totalMinor,0)
  fail(discounted(s,211),'INVALID_DISCOUNT')
})

test('reject invalid discounts, unsafe totals and values that would overflow SQLite return math',t=>{
  const {db,s,state}=fixture(t)
  state.user.role='admin'
  for(const d of [-1,0.1,NaN,Infinity,'5',null,2**53,101]) {
    fail(s.quoteSale({...cart,discountMinor:d}),'INVALID_DISCOUNT')
    fail(s.quoteSale({...cart,lines:[{...line,discountMinor:d}]}),'INVALID_DISCOUNT')
  }
  const max=Number.MAX_SAFE_INTEGER
  db.prepare('UPDATE product_variants SET price_minor=? WHERE id=1').run(max)
  const huge={...line,expectedPriceMinor:max}
  assert.equal(ok(s.quoteSale({...cart,lines:[huge],discountMinor:max-1})).totalMinor,1)
  fail(s.quoteSale({...cart,lines:[huge,{...line,variantId:2,expectedPriceMinor:150}]}),'AMOUNT_OVERFLOW')
  db.exec(`UPDATE product_variants SET price_minor=100 WHERE id=3;
    INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled,notes)
    VALUES(3,1,'adjustment',10000000000,'fixture')`)
  fail(s.quoteSale({...cart,lines:[{...line,variantId:3,quantityScaled:10000000000}]}),'AMOUNT_OVERFLOW')
})

test('discount permission revoked before returning a quote suppresses the result',t=>{
  const {db}=fixture(t)
  const user={id:1,role:'manager'}
  let checks=0
  const service=createSalesCartService(db,{requirePermission(key){
    if(key==='sales.discount' && ++checks===2) throw Error('revoked')
    return user
  }})
  fail(discounted(service),'FORBIDDEN')
  assert.equal(checks,2)
})

import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { withCheckoutStock } from '../src/main/database/checkoutStock.ts'

const cordLine={...line,variantId:3,quantityScaled:1250,expectedPriceMinor:200}
const mixed={...cart,lines:[line,cordLine]}
function balance(db,id){
  return db.prepare('SELECT sum(quantity_change_scaled) AS n FROM stock_movements WHERE variant_id=?').get(id).n
}
// Test-only invoice writer on the same connection as the stock guard.
function invoice(db){
  return ({quote,actorId,movementIds})=>{
    const saleId=db.prepare("INSERT INTO sales(invoice_no,user_id) VALUES('S1',?)").run(actorId).lastInsertRowid
    quote.lines.forEach((l,i)=>db.prepare(`INSERT INTO sale_items
      (sale_id,variant_id,movement_id,sku,item_name,unit_code,quantity_scaled,unit_price_minor,unit_cost_minor,gross_minor,discount_minor)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run(saleId,l.variantId,movementIds[i],l.sku,l.itemName,l.unitCode,
        l.quantityScaled,l.unitPriceMinor,[0,30,60,90][l.variantId],l.grossMinor,l.discountMinor))
    db.prepare("INSERT INTO payments(sale_id,user_id,direction,method,amount_minor) VALUES(?,?,'receipt','cash',?)")
      .run(saleId,actorId,quote.totalMinor)
    return {ok:true,data:{saleId}}
  }
}

test('availability refresh returns all short lines without private ledger values',t=>{
  const {db,s,state}=fixture(t)
  assert.equal(ok(s.checkStock(mixed)).sufficient,true)
  db.exec(`INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled,notes)
    VALUES(1,1,'damage',-3,'broken'),(3,1,'damage',-1,'torn')`)
  assert.deepEqual(ok(s.checkStock(mixed)),{sufficient:false,lines:[
    {variantId:1,sufficient:false},{variantId:3,sufficient:false}]})
  assert.equal(db.prepare('SELECT count(*) n FROM stock_movements').get().n,5)
  state.status='locked'
  fail(s.checkStock(mixed),'FORBIDDEN')
})

test('one scaled unit short blocks the entire sale and stale totals cannot deduct',t=>{
  const {db,permissions}=fixture(t)
  const run=(c,total)=>withCheckoutStock(db,permissions,c,total,invoice(db))
  fail(run({...mixed,lines:[line,{...cordLine,quantityScaled:1251}]},350),'INSUFFICIENT_STOCK')
  fail(run(mixed,349),'TOTAL_CHANGED')
  assert.equal(balance(db,1),3)
  assert.equal(balance(db,3),1250)
  ok(run(mixed,350))
  assert.equal(balance(db,1),2)
  assert.equal(balance(db,3),0)
})

for(const last of [{...line,quantityScaled:3},cordLine]){
  test('two connections contest the final stock of variant '+last.variantId,t=>{
    const {db,permissions}=fixture(t)
    const dir=mkdtempSync(join(tmpdir(),'aura-stock-'))
    const path=join(dir,'stock.db')
    db.prepare('VACUUM INTO ?').run(path)
    const a=new DatabaseSync(path),b=new DatabaseSync(path)
    t.after(()=>{a.close();b.close();rmSync(dir,{recursive:true,force:true})})
    for(const c of [a,b]) c.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=0; PRAGMA foreign_keys=ON')
    const order={...cart,lines:[last]}
    const total=ok(createSalesCartService(b,permissions).quoteSale(order)).totalMinor
    const compete=()=>withCheckoutStock(b,permissions,order,total,invoice(b))
    let racing
    ok(withCheckoutStock(a,permissions,order,total,ctx=>{
      racing=compete()
      return invoice(a)(ctx)
    }))
    fail(racing,'BUSY')
    fail(compete(),'INSUFFICIENT_STOCK')
    assert.equal(balance(b,last.variantId),0)
    assert.equal(b.prepare("SELECT count(*) n FROM stock_movements WHERE movement_type='sale'").get().n,1)
  })
}

test('late invoice failure, missing links and revoked session roll back the entire transaction',t=>{
  const {db,permissions,state}=fixture(t)
  const run=writer=>withCheckoutStock(db,permissions,mixed,350,writer)
  db.exec('BEGIN')
  fail(run(invoice(db)),'BUSY')
  assert.equal(db.isTransaction,true)
  db.exec('ROLLBACK')
  fail(run(()=>({ok:true,data:{saleId:1}})),'FAILED')
  fail(run(ctx=>{invoice(db)(ctx);throw new Error('late failure')}),'FAILED')
  fail(run(ctx=>{const result=invoice(db)(ctx);state.status='locked';return result}),'FORBIDDEN')
  assert.equal(db.isTransaction,false)
  for(const table of ['sales','sale_items','payments']){
    assert.equal(db.prepare('SELECT count(*) n FROM '+table).get().n,0)
  }
  assert.equal(balance(db,1),3)
  assert.equal(balance(db,3),1250)
})

test('unexpected second deduction during invoice creation fails the final balance check',t=>{
  const {db,permissions}=fixture(t)
  const result=withCheckoutStock(db,permissions,cart,100,ctx=>{
    const posted=invoice(db)(ctx)
    db.exec("INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled,notes) VALUES(1,1,'damage',-1,'unexpected')")
    return posted
  })
  fail(result,'FAILED')
  assert.equal(balance(db,1),3)
  assert.equal(db.prepare('SELECT count(*) n FROM sales').get().n,0)
})

import { createSalesInvoice } from '../src/main/database/salesInvoiceRepository.ts'

function cash(db){
  return ({saleId,totalMinor},actor)=>{
    if(totalMinor) db.prepare("INSERT INTO payments(sale_id,user_id,direction,method,amount_minor) VALUES(?,?,'receipt','cash',?)")
      .run(saleId,actor,totalMinor)
    return {ok:true,data:{paidMinor:totalMinor}}
  }
}
function setting(db,key,value){
  db.prepare('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run('invoice.'+key,value)
}
const nextNumber=db=>db.prepare("SELECT value FROM settings WHERE key='invoice.sales_next'").get()?.value

test('numbering skips case-insensitive collisions and keeps the sequence across formats',t=>{
  const {db,permissions}=fixture(t)
  db.exec("INSERT INTO sales(invoice_no,user_id) VALUES('inv-000001',1)")
  const post=()=>ok(createSalesInvoice(db,permissions,cart,100,cash(db)))
  assert.equal(post().invoiceNo,'INV-000002')
  setting(db,'sales_prefix','بيع-')
  setting(db,'number_width','1')
  setting(db,'start_number','99')
  assert.equal(post().invoiceNo,'بيع-99')
  setting(db,'start_number','1')
  assert.equal(post().invoiceNo,'بيع-100')
  assert.equal(nextNumber(db),'101')
})

test('historical customer and fractional product snapshots survive catalog changes',t=>{
  const {db,permissions,state}=fixture(t)
  state.user.role='manager'
  const order={...mixed,customerId:1,discountMinor:35}
  const receipt=ok(createSalesInvoice(db,permissions,order,315,cash(db)))
  assert.equal(receipt.invoiceNo,'INV-000001')
  assert.equal(JSON.stringify(receipt).toLowerCase().includes('cost'),false)
  db.exec(`UPDATE customers SET name='Changed' WHERE id=1;
    UPDATE products SET name_en='New cord' WHERE id=2;
    UPDATE product_variants SET sku='NEW',price_minor=600,cost_minor=300 WHERE id=3`)
  const r=db.prepare(`SELECT customer_name,user_id,sku,item_name,unit_code,quantity_scaled,
    unit_price_minor,unit_cost_minor,discount_minor,total_minor FROM sales s
    JOIN sale_items i ON i.sale_id=s.id WHERE s.id=? AND variant_id=3`).get(receipt.saleId)
  assert.deepEqual({...r},{customer_name:'Ali',user_id:1,sku:'CORD',item_name:'Cord',unit_code:'m',
    quantity_scaled:1250,unit_price_minor:200,unit_cost_minor:90,discount_minor:25,total_minor:225})
})

test('missing, malformed and overflowing settings fail without consuming stock',t=>{
  const {db,permissions}=fixture(t)
  for(const [key,value] of [['sales_prefix',' '],['sales_prefix',' INV'],['sales_prefix','A\0B'],
    ['number_width','0'],['number_width','17'],['start_number','2e1'],['start_number','1.5'],
    ['sales_next','-1'],['sales_next','9007199254740991'],['sales_next','9007199254740992']]){
    setting(db,key,value)
    fail(createSalesInvoice(db,permissions,cart,100,cash(db)),'INVALID_INVOICE_SETTINGS')
    db.prepare('DELETE FROM settings WHERE key=?').run('invoice.'+key)
    if(key!=='sales_next') setting(db,key,({sales_prefix:'INV-',number_width:'6',start_number:'1'})[key])
  }
  db.exec("DELETE FROM settings WHERE key='invoice.number_width'")
  fail(createSalesInvoice(db,permissions,cart,100,cash(db)),'INVALID_INVOICE_SETTINGS')
  assert.equal(balance(db,1),3)
  assert.equal(nextNumber(db),undefined)
})

test('line and settlement failures roll back numbers, movements, invoices and receipts',t=>{
  const {db,permissions}=fixture(t)
  const post=fn=>createSalesInvoice(db,permissions,mixed,350,fn)
  db.exec("CREATE TRIGGER reject_second BEFORE INSERT ON sale_items WHEN NEW.variant_id=3 BEGIN SELECT RAISE(ABORT,'fail'); END")
  fail(post(cash(db)),'FAILED')
  db.exec('DROP TRIGGER reject_second')
  fail(post((...args)=>{cash(db)(...args);return {ok:false,code:'INVALID_PAYMENT'}}),'INVALID_PAYMENT')
  fail(post(()=>({ok:true,data:{paidMinor:350}})),'FAILED')
  assert.equal(nextNumber(db),undefined)
  assert.equal(balance(db,1),3)
  assert.equal(balance(db,3),1250)
  for(const table of ['sales','sale_items','payments']) assert.equal(db.prepare('SELECT count(*) n FROM '+table).get().n,0)
  assert.equal(ok(post(cash(db))).invoiceNo,'INV-000001')
})

test('concurrent invoice writers serialize allocation and retry with the next number',t=>{
  const {db,permissions}=fixture(t)
  const dir=mkdtempSync(join(tmpdir(),'aura-invoice-'))
  const path=join(dir,'sales.db')
  db.prepare('VACUUM INTO ?').run(path)
  const a=new DatabaseSync(path),b=new DatabaseSync(path)
  t.after(()=>{a.close();b.close();rmSync(dir,{recursive:true,force:true})})
  for(const c of [a,b]) c.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=0; PRAGMA foreign_keys=ON')
  const second=()=>createSalesInvoice(b,permissions,cart,100,cash(b))
  let racing
  const first=ok(createSalesInvoice(a,permissions,cart,100,(...args)=>{
    racing=second()
    return cash(a)(...args)
  }))
  fail(racing,'BUSY')
  assert.equal(first.invoiceNo,'INV-000001')
  assert.equal(ok(second()).invoiceNo,'INV-000002')
  assert.equal(balance(b,1),1)
})

test('a full collision window fails closed and a rejected settlement keeps the existing counter',t=>{
  const {db,permissions}=fixture(t)
  db.exec(`WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<1000)
    INSERT INTO sales(invoice_no,user_id) SELECT printf('INV-%06d',n),1 FROM seq`)
  const post=fn=>createSalesInvoice(db,permissions,cart,100,fn)
  fail(post(cash(db)),'INVALID_INVOICE_SETTINGS')
  assert.equal(nextNumber(db),undefined)
  setting(db,'sales_next','1001')
  fail(post(()=>({ok:false,code:'INVALID_PAYMENT'})),'INVALID_PAYMENT')
  assert.equal(nextNumber(db),'1001')
  assert.equal(ok(post(cash(db))).invoiceNo,'INV-001001')
  assert.equal(nextNumber(db),'1002')
  assert.equal(balance(db,1),2)
})

const paymentOrder=(payments,changes={})=>({...cart,expectedTotalMinor:100,payments,...changes})
const tender=tenderedMinor=>({method:'cash',tenderedMinor})
const card=amountMinor=>({method:'card',amountMinor})
const transfers={method:'transfer',amountMinor:25,reference:' TX-123 '}
const wallet={method:'wallet',amountMinor:15,reference:'محفظة-١٢'}
function paymentRows(db){
  return db.prepare('SELECT method,amount_minor,reference,user_id,direction FROM payments ORDER BY id')
    .all().map(r=>Object.values(r))
}

for (const method of ['card','wallet','transfer','cash']) test('full payment by '+method,t=>{
  const {s,db}=fixture(t)
  const receipt=ok(s.postSale(paymentOrder([method==='cash'?tender(100):{method,amountMinor:100}])))
  assert.deepEqual([receipt.paidMinor,receipt.balanceMinor,receipt.changeMinor],[100,0,0])
  assert.deepEqual(paymentRows(db),[[method,100,null,1,'receipt']])
  assert.equal(balance(db,1),2)
})

test('split tender in arbitrary order stores only applied cash and returns exact change',t=>{
  const {s,db}=fixture(t)
  const input=paymentOrder([tender(100),transfers,card(30),wallet])
  const copy=structuredClone(input)
  const r=ok(s.postSale(input))
  assert.deepEqual(input,copy)
  assert.deepEqual([r.totalMinor,r.paidMinor,r.balanceMinor,r.changeMinor],[100,100,0,70])
  assert.deepEqual(paymentRows(db),[
    ['transfer',25,'TX-123',1,'receipt'],['card',30,null,1,'receipt'],
    ['wallet',15,'محفظة-١٢',1,'receipt'],['cash',30,null,1,'receipt']])
  assert.equal(JSON.stringify(r).includes('TX-123'),false)
})

test('payment validation rejects invalid shapes, amounts, references and overpayment before writing',t=>{
  const {s,db}=fixture(t)
  let reads=0
  const getter={method:'card',get amountMinor(){reads++;return 100}}
  for(const payments of [
    null,{},new Array(1),Array(11).fill(card(1)),[null],[getter],[new Proxy(card(100),{})],
    [tender(1),tender(99)],[card(101)],[tender(1),card(100)],[card(90),wallet],
    [tender(0)],[tender(-1)],[tender('100')],[card(0)],[card(0.5)],[card(NaN)],
    [card(Infinity)],[tender(Number.MAX_SAFE_INTEGER+1)],[{...card(100),method:'other'}],
    [{...tender(100),reference:'x'}],[{...card(100),cvv:'123'}],
    ...[' ','a'.repeat(101),'a\nb','4111 1111 1111 1111',null,42].map(reference=>[{...card(100),reference}])
  ]) fail(s.postSale(paymentOrder(payments)),'INVALID_PAYMENT')
  fail(s.postSale(paymentOrder([card(100)],{userId:2})),'INVALID_INPUT')
  fail(s.postSale(paymentOrder([tender(100)],{expectedTotalMinor:99})),'TOTAL_CHANGED')
  assert.equal(reads,0)
  assert.equal(nextNumber(db),undefined)
  assert.equal(balance(db,1),3)
  assert.deepEqual(paymentRows(db),[])
})

test('second receipt failure rolls back stock, numbering and previous payment',t=>{
  const {db,s}=fixture(t)
  db.exec("CREATE TRIGGER reject_cash BEFORE INSERT ON payments WHEN NEW.method='cash' BEGIN SELECT RAISE(ABORT,'fail'); END")
  const input=paymentOrder([card(40),tender(80)])
  fail(s.postSale(input),'FAILED')
  assert.equal(db.isTransaction,false)
  for(const table of ['payments','sale_items','sales']) assert.equal(db.prepare('SELECT count(*) n FROM '+table).get().n,0)
  assert.equal(nextNumber(db),undefined)
  assert.equal(balance(db,1),3)
  db.exec('DROP TRIGGER reject_cash')
  assert.equal(ok(s.postSale(input)).invoiceNo,'INV-000001')
})

test('session lock and unauthorized underpayment leave no partial receipts',t=>{
  const {db,s,state}=fixture(t)
  fail(s.postSale(paymentOrder([card(99)])),'FORBIDDEN')
  fail(s.postSale(paymentOrder([])),'FORBIDDEN')
  state.status='locked'
  fail(s.postSale(paymentOrder([tender(100)])),'FORBIDDEN')
  assert.equal(balance(db,1),3)
  assert.deepEqual(paymentRows(db),[])
  assert.equal(nextNumber(db),undefined)
})

test('zero total accepts no receipts and maximum cash tender stays exact',t=>{
  const {db,s,state}=fixture(t)
  state.user.role='manager'
  const zero={discountMinor:100,expectedTotalMinor:0}
  fail(s.postSale(paymentOrder([tender(1)],zero)),'INVALID_PAYMENT')
  assert.equal(ok(s.postSale(paymentOrder([],zero))).paidMinor,0)
  assert.deepEqual(paymentRows(db),[])
  const result=ok(s.postSale(paymentOrder([tender(Number.MAX_SAFE_INTEGER)])))
  assert.equal(result.changeMinor,Number.MAX_SAFE_INTEGER-100)
  assert.deepEqual(paymentRows(db),[['cash',100,null,1,'receipt']])
})

test('partial split requires Pro management and an active customer',t=>{
  const partial=paymentOrder([wallet,tender(25)],{customerId:1})
  for(const edition of ['standard','pro']){
    const {state,db,s}=fixture(t,edition)
    fail(s.postSale(partial),'FORBIDDEN')
    state.user.role='manager'
    if(edition==='standard'){
      fail(s.postSale(partial),'FORBIDDEN')
      assert.deepEqual(paymentRows(db),[])
      continue
    }
    fail(s.postSale({...partial,customerId:null}),'CUSTOMER_REQUIRED')
    db.exec('UPDATE customers SET is_active=0')
    fail(s.postSale(partial),'NOT_FOUND')
    db.exec('UPDATE customers SET is_active=1')
    const r=ok(s.postSale(partial))
    assert.deepEqual([r.paidMinor,r.balanceMinor,r.changeMinor],[40,60,0])
    assert.equal(db.prepare('SELECT balance_minor FROM sale_balances').get().balance_minor,60)
  }
})

import { createCustomerReads } from '../src/main/database/customerReads.ts'
const onAccount=(payments=[])=>paymentOrder(payments,{customerId:1})
const account=db=>ok(createCustomerReads(db).getCustomerBalance(1))

for(const role of ['admin','manager']) test('Pro '+role+' can post full credit and accumulate only the unpaid remainder',t=>{
  const {db,s,state}=fixture(t,'pro')
  state.user.role=role
  const first=ok(s.postSale(onAccount()))
  assert.equal(first.balanceMinor,100)
  assert.equal(first.paidMinor,0)
  assert.deepEqual(paymentRows(db),[])
  const second=ok(s.postSale(onAccount([card(20),tender(15)])))
  assert.equal(second.balanceMinor,65)
  assert.equal(second.changeMinor,0)
  assert.equal('owedMinor' in second,false)
  assert.deepEqual(account(db),{customerId:1,owedMinor:165,refundDueMinor:0,balanceMinor:165})
  assert.equal(balance(db,1),1)
  state.user.role='cashier'
  ok(s.postSale(onAccount([tender(150)])))
  assert.equal(account(db).owedMinor,165)
})

test('credit requires authorized edition, identified active customer and trusted amounts',t=>{
  for(const edition of ['standard','pro']){
    const {db,s,state,features}=fixture(t,edition)
    fail(s.postSale(onAccount()),'FORBIDDEN')
    state.user.role='admin'
    fail(s.postSale({...onAccount(),balanceMinor:0}),'INVALID_INPUT')
    fail(s.postSale({...onAccount(),customerId:0}),'INVALID_INPUT')
    fail(s.postSale({...onAccount(),customerId:777}),'NOT_FOUND')
    fail(s.postSale(paymentOrder([])),edition==='pro'?'CUSTOMER_REQUIRED':'FORBIDDEN')
    features.creditSales=false
    fail(s.postSale(onAccount()),'FORBIDDEN')
    assert.equal(nextNumber(db),undefined)
    assert.equal(account(db).owedMinor,0)
    assert.equal(balance(db,1),3)
  }
})

test('pending refund is preserved even when new credit makes net balance zero',t=>{
  const {db,s,state}=fixture(t,'pro')
  state.user.role='manager'
  ok(s.postSale(onAccount([card(100)])))
  db.exec(`INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled)
    VALUES(1,1,'customer_return',1);
    INSERT INTO sale_items(sale_id,variant_id,movement_id,original_item_id,sku,item_name,unit_code,
      quantity_scaled,unit_price_minor,unit_cost_minor,gross_minor,discount_minor)
    SELECT sale_id,variant_id,last_insert_rowid(),id,sku,item_name,unit_code,
      quantity_scaled,unit_price_minor,unit_cost_minor,gross_minor,discount_minor FROM sale_items WHERE id=1`)
  assert.equal(account(db).refundDueMinor,100)
  ok(s.postSale(onAccount()))
  assert.deepEqual(account(db),{customerId:1,owedMinor:100,refundDueMinor:100,balanceMinor:0})
  assert.throws(()=>db.exec('UPDATE customers SET is_active=0 WHERE id=1'))
})

test('revocation between credit approval and commit rolls back all writes',t=>{
  const {db,state,permissions,features}=fixture(t,'pro')
  state.user.role='manager'
  let checks=0
  const s=createSalesCartService(db,{...permissions,requireCheckout(...args){
    if(++checks===2) features.creditSales=false
    return permissions.requireCheckout(...args)
  }})
  fail(s.postSale(onAccount([card(50)])),'FORBIDDEN')
  assert.equal(checks,2)
  assert.equal(balance(db,1),3)
  assert.equal(nextNumber(db),undefined)
  assert.deepEqual(paymentRows(db),[])
  assert.equal(account(db).owedMinor,0)
})

test('an unexpected receipt on a prior invoice aborts the whole credit transaction',t=>{
  const {db,s,state}=fixture(t,'pro')
  state.user.role='admin'
  ok(s.postSale(onAccount()))
  db.exec(`CREATE TRIGGER prior_payment AFTER INSERT ON sales BEGIN
    INSERT INTO payments(sale_id,user_id,direction,method,amount_minor) VALUES(1,1,'receipt','cash',10);
    END`)
  fail(s.postSale(onAccount([card(30)])),'FAILED')
  assert.equal(account(db).owedMinor,100)
  assert.equal(nextNumber(db),'2')
  assert.equal(balance(db,1),2)
  assert.deepEqual(paymentRows(db),[])
})

test('unsafe accumulated debt fails before any deductions',t=>{
  const {db,s,state}=fixture(t,'pro')
  state.user.role='manager'
  db.exec(`INSERT INTO sales(invoice_no,user_id,customer_id,customer_name) VALUES('OLD',1,1,'Ali');
    INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled) VALUES(1,1,'sale',-1);
    INSERT INTO sale_items(sale_id,variant_id,movement_id,sku,item_name,unit_code,
      quantity_scaled,unit_price_minor,unit_cost_minor,gross_minor,discount_minor)
    VALUES(1,1,last_insert_rowid(),'RG-A','Ring','pcs',1,9007199254740991,30,9007199254740991,0)`)
  fail(s.postSale(onAccount()),'AMOUNT_OVERFLOW')
  assert.equal(account(db).owedMinor,Number.MAX_SAFE_INTEGER)
  assert.equal(balance(db,1),2)
  assert.equal(nextNumber(db),undefined)
})

test('two checkout connections serialize credit and retain both outstanding amounts',t=>{
  const {db,state,permissions}=fixture(t,'pro')
  state.user.role='manager'
  const dir=mkdtempSync(join(tmpdir(),'aura-credit-'))
  const path=join(dir,'credit.db')
  db.prepare('VACUUM INTO ?').run(path)
  const a=new DatabaseSync(path),b=new DatabaseSync(path)
  t.after(()=>{a.close();b.close();rmSync(dir,{recursive:true,force:true})})
  for(const c of [a,b]) c.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=0; PRAGMA foreign_keys=ON')
  const second=createSalesCartService(b,permissions)
  let racing
  const first=createSalesCartService(a,{...permissions,requireCheckout(...args){
    if(!racing) racing=second.postSale(onAccount([card(30)]))
    return permissions.requireCheckout(...args)
  }})
  ok(first.postSale(onAccount()))
  fail(racing,'BUSY')
  ok(second.postSale(onAccount([card(30)])))
  assert.equal(account(a).owedMinor,170)
  assert.equal(account(b).balanceMinor,170)
  assert.equal(balance(b,1),1)
})
