import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { runMigrations } from '../../src/main/database/migrate.ts'
import { createProductRepository } from '../../src/main/database/productRepository.ts'
import { createPolicy } from '../../src/main/editionPolicy.ts'
import { createPermissionService } from '../../src/main/services/permissionService.ts'
import { parseUnitQuantity } from '../../src/shared/unitQuantity.ts'
import { priceCart, settle } from './reference.mjs'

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
const order={lines:[cord,ring],discountMinor:1,expectedTotalMinor:150,customerId:null,payments:[cash(200)]}

function allocate(db) {
  const settings=Object.fromEntries(db.prepare("SELECT key,value FROM settings WHERE key LIKE 'invoice.%'").all().map(r=>[r.key,r.value]))
  const prefix=settings['invoice.sales_prefix']
  const width=Number(settings['invoice.number_width'])
  let next=Math.max(Number(settings['invoice.start_number']),Number(settings['invoice.sales_next'] ?? 1))
  if (!prefix?.trim() || prefix!==prefix.trim() || !Number.isInteger(width) || width<1 || width>16 ||
      !Number.isSafeInteger(next) || next<1) throw Error('INVALID_INVOICE_SETTINGS')
  const exists=db.prepare('SELECT 1 FROM sales WHERE invoice_no=?')
  for (let i=0;i<1000 && Number.isSafeInteger(next+1);i++,next++) {
    const no=prefix+String(next).padStart(width,'0')
    if (exists.get(no)) continue
    db.prepare(`INSERT INTO settings(key,value) VALUES('invoice.sales_next',?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(String(next+1))
    return no
  }
  throw Error('INVALID_INVOICE_SETTINGS')
}

// Trusted test inputs and simulated sessions only. This is a schema exercise.
function post(db,input=order,edition='standard',role='admin') {
  const user={id:role==='admin'?1:2,role}
  const permissions=createPermissionService({getStateForAuthorization:()=>({
    status:'authenticated',user,mustChangePassword:false
  })},createPolicy(edition==='standard',edition))
  if (db.isTransaction) throw Error('BUSY')
  db.exec('BEGIN IMMEDIATE')
  try {
    const actor=permissions.requirePermission('sales.create')
    permissions.requirePermission('products.lookup')
    if (role==='cashier' && (input.discountMinor || input.lines.some(l=>l.discountMinor))) throw Error('FORBIDDEN')
    const customer=input.customerId===null ? null :
      db.prepare('SELECT id,name FROM customers WHERE id=? AND is_active=1').get(input.customerId)
    if (input.customerId!==null && !customer) throw Error('INACTIVE')
    const variants=new Map()
    const quote=priceCart(input.lines,input.discountMinor,id=>{
      const row=db.prepare(`SELECT v.sku,v.cost_minor,v.price_minor AS priceMinor,u.code,u.decimal_places AS places,
        coalesce(p.name_ar,p.name_en) AS label,b.quantity_scaled AS stock,
        (v.is_active AND p.is_active AND u.is_active AND (p.category_id IS NULL OR c.is_active=1)) AS active
        FROM product_variants v JOIN products p ON p.id=v.product_id JOIN units u ON u.id=v.unit_id
        LEFT JOIN categories c ON c.id=p.category_id JOIN inventory_balances b ON b.variant_id=v.id
        WHERE v.id=?`).get(id)
      variants.set(id,row)
      return row
    })
    if (quote.totalMinor!==input.expectedTotalMinor) throw Error('TOTAL_CHANGED')
    const payment=settle(quote.totalMinor,input.payments)
    const invoiceNo=allocate(db)
    const id=db.prepare('INSERT INTO sales(invoice_no,customer_id,customer_name,user_id) VALUES(?,?,?,?)')
      .run(invoiceNo,input.customerId,customer?.name ?? null,actor.id).lastInsertRowid
    for (const line of quote.lines) {
      const v=variants.get(line.variantId)
      const move=db.prepare(`INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled)
        VALUES(?,?,'sale',?)`).run(line.variantId,actor.id,-line.quantityScaled).lastInsertRowid
      db.prepare(`INSERT INTO sale_items(sale_id,variant_id,movement_id,sku,item_name,unit_code,
        quantity_scaled,unit_price_minor,unit_cost_minor,gross_minor,discount_minor) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
        .run(id,line.variantId,move,v.sku,v.label,v.code,line.quantityScaled,v.priceMinor,v.cost_minor,line.grossMinor,line.discountMinor)
    }
    for (const r of payment.receipts) db.prepare(`INSERT INTO payments(sale_id,user_id,direction,method,amount_minor,reference)
      VALUES(?,?,'receipt',?,?,?)`).run(id,actor.id,r.method,r.amountMinor,r.reference)
    const row=db.prepare('SELECT * FROM sale_balances WHERE sale_id=?').get(id)
    assert.equal(row.net_minor,quote.totalMinor)
    assert.equal(row.paid_minor,payment.paidMinor)
    assert.equal(row.balance_minor,payment.balanceMinor)
    permissions.requireCheckout(row.balance_minor,row.customer_id)
    db.exec('COMMIT')
    return {invoiceNo,...payment}
  } finally {
    if(db.isTransaction) db.exec('ROLLBACK')
  }
}

const snapshot=db=>['sales','sale_items','payments','stock_movements','inventory_balances','settings']
  .map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY 1').all())

test('exact barcode preserves leading zeros and excludes inactive variants and costs',t=>{
  const {db}=fixture(t)
  const repo=createProductRepository(db,()=>false)
  const scan=barcode=>repo.lookup({mode:'barcode',barcode}).data.items
  assert.equal(scan('00123')[0].variantId,1)
  assert.ok(!('costMinor' in scan('00123')[0]))
  assert.deepEqual(scan('123'),[])
  db.exec('UPDATE product_variants SET is_active=0 WHERE id=1')
  assert.deepEqual(scan('00123'),[])
  assert.throws(()=>post(db),/INACTIVE/)
})

test('fractional quantities round half up once and reject excess precision',()=>{
  assert.equal(parseUnitQuantity('٠٫٥',3),500)
  assert.equal(parseUnitQuantity('0.5',0),null)
  assert.equal(parseUnitQuantity('0.0001',3),null)
  const load=()=>({active:true,priceMinor:101,places:3,stock:500})
  assert.equal(priceCart([cord],0,load).grossMinor,51)
  assert.throws(()=>priceCart([{...cord,quantityScaled:0.5}],0,load),/INVALID_QUANTITY/)
  assert.throws(()=>priceCart([{...cord,quantityScaled:1e9}],0,()=>({...load(),stock:1e9,places:0})),/AMOUNT_OVERFLOW/)
})

test('discount allocation is exact and stable under line reordering',()=>{
  const load=()=>({active:true,priceMinor:100,places:0,stock:2})
  const lines=[ring,{...ring,variantId:1},{...ring,variantId:3,discountMinor:25}]
  for (let d=0;d<=275;d++) {
    const quote=priceCart(lines,d,load)
    const reverse=priceCart([...lines].reverse(),d,load)
    assert.deepEqual(quote.lines,reverse.lines.reverse())
    assert.equal(quote.lines.reduce((s,l)=>s+l.totalMinor,0),275-d)
    assert.ok(quote.lines.every(l=>l.totalMinor>=0))
  }
  assert.equal(priceCart(lines,1,load).lines[1].discountMinor,1)
  assert.throws(()=>priceCart(lines,276,load),/INVALID_DISCOUNT/)
})

test('stale, duplicate, empty and overstocked carts cannot post',t=>{
  const {db}=fixture(t)
  const before=snapshot(db)
  for(const [patch,code] of [[{lines:[]},'INVALID_INPUT'],[{lines:[ring,ring]},'DUPLICATE_VARIANT'],
    [{lines:[{...ring,quantityScaled:3}]},'INSUFFICIENT_STOCK'],[{expectedTotalMinor:149},'TOTAL_CHANGED'],
    [{lines:[{...ring,expectedPriceMinor:99}]},'PRICE_CHANGED'],[{customerId:999},'INACTIVE']]) {
    assert.throws(()=>post(db,{...order,...patch}),new RegExp(code))
  }
  assert.deepEqual(snapshot(db),before)
})

test('Standard split tender, cash change and exact linked stock deductions',t=>{
  const {db}=fixture(t)
  const sale=post(db,{...order,payments:[cash(100),card(70)]})
  assert.equal(sale.invoiceNo,'INV-000001')
  assert.equal(sale.changeMinor,20)
  assert.equal(sale.balanceMinor,0)
  assert.deepEqual(db.prepare('SELECT amount_minor FROM payments ORDER BY id').all().map(r=>r.amount_minor),[70,80])
  assert.deepEqual(db.prepare('SELECT quantity_scaled FROM inventory_balances ORDER BY variant_id').all().map(r=>r.quantity_scaled),[1000,1])
  assert.equal(db.prepare(`SELECT count(*) n FROM sale_items i JOIN stock_movements m ON m.id=i.movement_id
    WHERE m.quantity_change_scaled=-i.quantity_scaled AND m.variant_id=i.variant_id AND m.movement_type='sale'`).get().n,2)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
})

test('cash and noncash validation',()=>{
  for(const list of [[card(151)],[cash(10),cash(20)],[card(150),cash(1)],[card(0)],[cash(-1)]]) {
    assert.throws(()=>settle(150,list),/INVALID_PAYMENT/)
  }
  assert.equal(settle(0,[]).balanceMinor,0)
})

test('credit requires Pro, management and an active linked customer',t=>{
  const {db}=fixture(t)
  const credit={...order,discountMinor:0,expectedTotalMinor:151,customerId:1,payments:[cash(51)]}
  const before=snapshot(db)
  assert.throws(()=>post(db,credit),/FORBIDDEN/)
  assert.throws(()=>post(db,credit,'pro','cashier'),/FORBIDDEN/)
  assert.throws(()=>post(db,{...credit,customerId:null},'pro'),/CUSTOMER_REQUIRED/)
  assert.throws(()=>post(db,order,'pro','cashier'),/FORBIDDEN/)
  assert.deepEqual(snapshot(db),before)
  assert.equal(post(db,credit,'pro').balanceMinor,100)
  assert.equal(db.prepare('SELECT balance_minor FROM customer_balances').get().balance_minor,100)
  db.exec("UPDATE customers SET name='Changed' WHERE id=1")
  assert.equal(db.prepare('SELECT customer_name FROM sales').get().customer_name,'منى')
})

test('payment failure reverts sequence and stock, retries skip existing invoice numbers',t=>{
  const {db}=fixture(t)
  db.exec("INSERT INTO sales(invoice_no,user_id) VALUES('inv-000001',1)")
  const before=snapshot(db)
  db.exec("CREATE TEMP TRIGGER fail AFTER INSERT ON payments BEGIN SELECT RAISE(FAIL,'late'); END")
  assert.throws(()=>post(db),/late/)
  assert.deepEqual(snapshot(db),before)
  db.exec('DROP TRIGGER fail')
  assert.equal(post(db).invoiceNo,'INV-000002')
  assert.equal(post(db).invoiceNo,'INV-000003')
})

test('competing writer rechecks last unit after commit and respects caller transactions',t=>{
  const {db,file}=fixture(t)
  const other=new DatabaseSync(file)
  try {
    db.exec('BEGIN IMMEDIATE')
    assert.throws(()=>post(db),/BUSY/)
    assert.equal(db.isTransaction,true)
    assert.throws(()=>post(other),e=>(e.errcode & 255)===5)
    db.exec('ROLLBACK')
    post(db,{...order,lines:[{...ring,quantityScaled:2}],discountMinor:0,expectedTotalMinor:200})
    assert.throws(()=>post(other),/INSUFFICIENT_STOCK/)
    assert.equal(other.prepare('SELECT count(*) n FROM sales').get().n,1)
  } finally {other.close()}
})
