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
  return {db,state,features,s:createSalesCartService(db,permissions)}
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
  fail(s.validateCart({...cart,discountMinor:1}),'INVALID_DISCOUNT')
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
    await auth.lock()
    fail(s.addItem(empty,sku),'FORBIDDEN')
  } finally {auth.dispose()}
})
