import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync,rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { runMigrations,backupMigrations } from '../src/main/database/migrate.ts'
import { createSupplierRepository } from '../src/main/database/supplierRepository.ts'
import { createPermissionService } from '../src/main/services/permissionService.ts'
import { createPolicy } from '../src/main/editionPolicy.ts'

function setup(t,legacy=false){
  const root=mkdtempSync(join(tmpdir(),'aura-supplier-'))
  const file=join(root,'store.db')
  const db=new DatabaseSync(file)
  t.after(()=>{db.close();rmSync(root,{recursive:true,force:true,maxRetries:5})})
  db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0')
  if(legacy){
    for(const m of backupMigrations.slice(0,18)) db.exec(m.sql)
    db.exec('PRAGMA user_version=18')
  }else runMigrations(db)
  db.prepare("INSERT INTO users(id,role_id,username,display_name,password_hash) SELECT 1,id,'owner','Owner','test' FROM roles WHERE code='admin'").run()
  const state={status:'authenticated',user:{id:1,role:'admin'},mustChangePassword:false}
  const auth={getStateForAuthorization:()=>state}
  const permissions=createPermissionService(auth,createPolicy(false,'pro'))
  return {db,file,state,auth,permissions,...createSupplierRepository(db,permissions)}
}
const draft=phone=>({mode:'create',values:{name:'  نور Noor  ',phone,address:' ',notes:'  Main  '}})
const rows=db=>db.prepare('SELECT * FROM suppliers ORDER BY id').all()
function ok(r){assert.equal(r.ok,true,JSON.stringify(r));return r.data}
function fail(r,code){assert.deepEqual(r,{ok:false,code})}

function fixture(t){
  const r=setup(t)
  const s=ok(r.saveSupplier(draft('01012345678')))
  return {...r,s}
}
function stock(db){
  db.exec(`INSERT INTO products(id,name_en) VALUES(1,'Ring');
    INSERT INTO product_variants(id,product_id,unit_id,sku,cost_minor,price_minor)
    SELECT 1,1,id,'R',500,750 FROM units WHERE code='pcs'`)
}
function write(db,action){
  db.exec('BEGIN IMMEDIATE')
  try {const v=action(); db.exec('COMMIT'); return v}
  finally {if(db.isTransaction) db.exec('ROLLBACK')}
}
function purchase(db,id,no,external=null){
  return write(db,()=>{
    const key=db.prepare(`INSERT INTO purchases(invoice_no,supplier_id,supplier_name,supplier_invoice_no,user_id)
      SELECT ?,id,name,?,1 FROM suppliers WHERE id=?`).run(no,external,id).lastInsertRowid
    const m=db.prepare("INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled) VALUES(1,1,'purchase',2)").run().lastInsertRowid
    const item=db.prepare(`INSERT INTO purchase_items(purchase_id,variant_id,movement_id,sku,item_name,unit_code,
      quantity_scaled,unit_cost_minor,gross_minor,discount_minor) VALUES(?,1,?,'R','Ring','pcs',2,500,1000,100)`).run(key,m).lastInsertRowid
    return {key,item}
  })
}
function pay(db,p,amount,direction='payment'){
  db.prepare(`INSERT INTO supplier_payments(purchase_id,user_id,direction,method,amount_minor)
    VALUES(?,1,?,'cash',?)`).run(p.key,direction,amount)
}
function sendBack(db,p){
  write(db,()=>{
    const m=db.prepare("INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled) VALUES(1,1,'supplier_return',-1)").run().lastInsertRowid
    db.prepare(`INSERT INTO purchase_items(purchase_id,variant_id,movement_id,original_item_id,sku,item_name,unit_code,
      quantity_scaled,unit_cost_minor,gross_minor,discount_minor) VALUES(?,1,?,?,'R','Ring','pcs',1,500,500,50)`).run(p.key,m,p.item)
  })
}
function store(t){
  const r=fixture(t)
  stock(r.db)
  return {...r,balance:()=>r.getSupplierBalance(r.s.id),
    history:(options={})=>r.getSupplierPurchases({supplierId:r.s.id,...options})}
}
test('empty and missing suppliers are distinct',t=>{
  const {s,balance,history,getSupplierBalance,getSupplierPurchases}=store(t)
  assert.deepEqual(ok(balance()),{supplierId:s.id,owedMinor:0,refundDueMinor:0,balanceMinor:0})
  assert.deepEqual(ok(history()),{items:[],more:false})
  fail(getSupplierBalance(999),'NOT_FOUND')
  fail(getSupplierPurchases({supplierId:999}),'NOT_FOUND')
})
test('split payments, returns, partial refunds and offsetting open invoices',t=>{
  const {s,db,balance,history}=store(t)
  const a=purchase(db,s.id,'P1','SUP1'), b=purchase(db,s.id,'P2')
  pay(db,a,300);pay(db,a,600);sendBack(db,a);pay(db,b,450)
  assert.deepEqual(ok(balance()),{supplierId:s.id,owedMinor:450,refundDueMinor:450,balanceMinor:0})
  pay(db,a,125,'refund')
  assert.deepEqual(ok(balance()),{supplierId:s.id,owedMinor:450,refundDueMinor:325,balanceMinor:125})
  const item=ok(history()).items[1]
  assert.deepEqual(item,{id:a.key,supplierId:s.id,supplierName:s.name,invoiceNo:'P1',supplierInvoiceNo:'SUP1',
    createdAt:db.prepare('SELECT created_at FROM purchases WHERE id=?').get(a.key).created_at,
    purchasedMinor:900,returnedMinor:450,sentMinor:900,refundedMinor:125,netMinor:450,paidMinor:775,balanceMinor:-325})
  pay(db,b,450)
  assert.equal(ok(balance()).balanceMinor,-325)
  pay(db,a,325,'refund')
  assert.equal(ok(balance()).balanceMinor,0)
})
test('archived and renamed suppliers keep original purchase snapshots',t=>{
  const {s,db,history,balance,saveSupplier,setSupplierActive}=store(t)
  const p=purchase(db,s.id,'P1')
  pay(db,p,900)
  const renamed=ok(saveSupplier({mode:'edit',expected:s,values:{...draft(null).values,name:'Changed'}}))
  ok(setSupplierActive({expected:renamed,active:false}))
  sendBack(db,p)
  assert.equal(ok(history()).items[0].supplierName,s.name)
  assert.equal(ok(balance()).refundDueMinor,450)
})
test('cursor excludes other suppliers and later inserts without skips or repeats',t=>{
  const {s,db,saveSupplier,history,balance}=store(t)
  const other=ok(saveSupplier(draft(null)))
  purchase(db,s.id,'A');purchase(db,other.id,'B');purchase(db,s.id,'C');purchase(db,s.id,'D')
  const first=ok(history({limit:2}))
  assert.equal(first.more,true)
  assert.deepEqual(first.items.map(i=>i.invoiceNo),['D','C'])
  purchase(db,s.id,'E')
  const last=ok(history({limit:2,beforeId:first.items[1].id}))
  assert.equal(last.more,false)
  assert.deepEqual(last.items.map(i=>i.invoiceNo),['A'])
  assert.equal(ok(balance()).owedMinor,3600)
  assert.deepEqual(ok(history({beforeId:1})),{items:[],more:false})
})
test('reject invalid ids, pagination, injected options, accessors and proxies',t=>{
  const {s,getSupplierBalance,getSupplierPurchases,history}=store(t)
  for(const n of [null,0,-1,1.1,'1',2**53]){
    fail(getSupplierBalance(n),'INVALID_INPUT')
    fail(history({beforeId:n}),'INVALID_INPUT')
    fail(history({limit:n}),'INVALID_INPUT')
  }
  for(const v of [null,{},new Proxy({supplierId:s.id},{}),{get supplierId(){throw Error()}},
    {supplierId:s.id,offset:0},{supplierId:s.id,limit:101}]){
    fail(getSupplierPurchases(v),'INVALID_INPUT')
  }
})
test('balances, purchases and status each require their designated permissions',t=>{
  const {s,db,permissions,auth}=store(t)
  const deny=key=>createSupplierRepository(db,{requirePermission(k){
    if(k===key) throw Error()
    return permissions.requirePermission(k)
  }})
  for(const r of [deny('suppliers.manage'),deny('suppliers.balances'),
    createSupplierRepository(db,createPermissionService(auth,createPolicy(false,'standard')))]){
    fail(r.getSupplierBalance(999),'FORBIDDEN')
    fail(r.getSupplierPurchases({supplierId:s.id}),'FORBIDDEN')
    fail(r.setSupplierActive({expected:s,active:false}),'FORBIDDEN')
  }
  const restricted=deny('purchases.manage')
  ok(restricted.getSupplierBalance(s.id))
  fail(restricted.getSupplierPurchases({supplierId:s.id}),'FORBIDDEN')
})
test('caller transaction remains open and revoked result is suppressed',t=>{
  const {db,balance,history,permissions,s}=store(t)
  db.exec('BEGIN')
  fail(balance(),'BUSY');fail(history(),'BUSY')
  assert.ok(db.isTransaction);db.exec('ROLLBACK')
  let calls=0
  const r=createSupplierRepository(db,{requirePermission(k){
    if(k==='suppliers.balances' && ++calls===2)throw Error()
    return permissions.requirePermission(k)
  }})
  fail(r.getSupplierBalance(s.id),'FORBIDDEN')
  assert.equal(db.isTransaction,false)
})
test('missing or inconsistent invoice views fail closed and release snapshot',t=>{
  const {db,s,balance,history}=store(t)
  purchase(db,s.id,'P')
  for(const clause of ['WHERE 0','']){
    db.exec(`CREATE TEMP VIEW purchase_balances AS SELECT purchase_id,supplier_id,invoice_no,
      net_minor+1 net_minor,paid_minor,balance_minor FROM main.purchase_balances ${clause}`)
    fail(history(),'FAILED');fail(balance(),'FAILED')
    assert.equal(db.isTransaction,false)
    db.exec('DROP VIEW temp.purchase_balances')
  }
  ok(balance())
})
test('supplier balance mismatch and missing invoice lines fail closed',t=>{
  const {db,s,balance,history}=store(t)
  db.exec('CREATE TEMP VIEW supplier_balances AS SELECT id supplier_id, 99 balance_minor FROM suppliers')
  fail(balance(),'FAILED')
  db.exec('DROP VIEW temp.supplier_balances')
  db.prepare("INSERT INTO purchases(invoice_no,supplier_id,supplier_name,user_id) VALUES('X',?,?,1)").run(s.id,s.name)
  fail(balance(),'FAILED');fail(history(),'FAILED')
})
test('unsafe monetary totals are rejected even when SQL views agree',t=>{
  const {db,s,balance,history}=store(t)
  const p=purchase(db,s.id,'X')
  db.exec(`INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled) VALUES(1,1,'purchase',1);
    INSERT INTO purchase_items(purchase_id,variant_id,movement_id,sku,item_name,unit_code,
    quantity_scaled,unit_cost_minor,gross_minor,discount_minor)
    VALUES(${p.key},1,last_insert_rowid(),'R','Ring','pcs',1,9007199254740991,9007199254740991,0)`)
  fail(history(),'FAILED');fail(balance(),'FAILED')
  assert.equal(db.isTransaction,false)
})
test('a concurrent payment is reflected only on the next balance snapshot',t=>{
  const {db,file,s,balance}=store(t)
  db.exec('PRAGMA journal_mode=WAL')
  const p=purchase(db,s.id,'P')
  const writer=new DatabaseSync(file)
  try{
    let posted=false
    db.function('post_once',value=>{
      if(!posted){
        pay(writer,p,300)
        posted=true
      }
      return value
    })
    db.exec(`CREATE TEMP VIEW purchase_balances AS SELECT purchase_id,supplier_id,invoice_no,
      post_once(net_minor) net_minor,paid_minor,balance_minor FROM main.purchase_balances`)
    assert.equal(ok(balance()).owedMinor,900)
    assert.ok(posted)
    assert.equal(ok(balance()).owedMinor,600)
  } finally {writer.close()}
})
