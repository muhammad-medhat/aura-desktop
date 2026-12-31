import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { backupMigrations } from '../../src/main/database/migrate.ts'
import { createPolicy } from '../../src/main/editionPolicy.ts'
import { createPermissionService } from '../../src/main/services/permissionService.ts'
import { normalize,prototypeUpgrade,register,search,balance,history,write } from './reference.mjs'

function fixture(t,upgrade=true){
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  db.exec('PRAGMA foreign_keys=ON')
  // The design prototype models the schema 17 upgrade, independent of later migrations.
  for(const migration of backupMigrations.slice(0,17)) db.exec(migration.sql)
  db.exec('PRAGMA user_version=17')
  db.exec(`INSERT INTO users(id,role_id,username,display_name,password_hash)
    SELECT 1,id,'owner','Owner','fixture' FROM roles WHERE code='admin';
    INSERT INTO products(id,name_en) VALUES(1,'Ring');
    INSERT INTO product_variants(id,product_id,unit_id,sku,cost_minor,price_minor)
    SELECT 1,1,id,'R',500,750 FROM units WHERE code='pcs'`)
  if(upgrade) prototypeUpgrade(db)
  return db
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

test('canonical Arabic, Persian and English phones keep local leading zeros',()=>{
  assert.equal(normalize('٠١٠ ۱۲۳۴-5678'),'01012345678')
  assert.equal(normalize('۰۰۲۰ ۱۰۱۲۳۴۵۶۷۸'),'+201012345678')
  assert.equal(normalize('  '),null)
  for(const invalid of ['123','+012345678','1--2345678','1234567x',12345678]) assert.equal(normalize(invalid),undefined)
})

test('names can repeat, absent phones coexist and archived phones stay reserved',t=>{
  const db=fixture(t)
  register(db,'Delta','+20 1012345678')
  db.exec('UPDATE suppliers SET is_active=0')
  assert.throws(()=>register(db,'Other','٠٠٢٠١٠١٢٣٤٥٦٧٨'),/DUPLICATE_PHONE/)
  register(db,'Delta')
  register(db,'Delta',' ')
  assert.throws(()=>db.exec("UPDATE suppliers SET phone='+201012345678' WHERE id=2"),/UNIQUE/)
  assert.throws(()=>db.exec("INSERT INTO suppliers(name,phone) VALUES('X','٠١٢٣٤٥٦٧٨٩')"),/INVALID_PHONE/)
  assert.throws(()=>register(db,'   '),/INVALID_INPUT/)
})

test('invalid or colliding legacy values prevent the entire upgrade',t=>{
  const db=fixture(t,false)
  db.exec("INSERT INTO suppliers(name,phone) VALUES('A','٠١٢٣٤٥٦٧٨٩'),('B','bad')")
  assert.throws(()=>prototypeUpgrade(db),/INVALID_PHONE/)
  db.exec("UPDATE suppliers SET phone='0123456789' WHERE id=2")
  assert.throws(()=>prototypeUpgrade(db),/DUPLICATE_PHONE/)
  assert.equal(db.prepare('SELECT phone FROM suppliers WHERE id=1').get().phone,'٠١٢٣٤٥٦٧٨٩')
  assert.equal(db.isTransaction,false)
  db.exec('UPDATE suppliers SET phone=NULL WHERE id=2')
  prototypeUpgrade(db)
  assert.equal(db.prepare('SELECT phone FROM suppliers WHERE id=1').get().phone,'0123456789')
})

test('Arabic diacritics, English case, literal wildcard and phone fragments',t=>{
  const db=fixture(t)
  register(db,'مَكْتَبــة النور','٠١٠ ۱۲۳۴-5678')
  register(db,'Delta  Trading 100%','+20 1112345678')
  db.exec('UPDATE suppliers SET is_active=0 WHERE id=2')
  assert.deepEqual(search(db,'مكتبة'),[1])
  assert.deepEqual(search(db,'DELTA trading',0),[2])
  assert.deepEqual(search(db,'%',1),[])
  assert.deepEqual(search(db,'%'),[2])
  assert.deepEqual(search(db,'۱۲۳٤'),[1,2])
  assert.deepEqual(search(db,'٠٠٢٠ ١١'),[2])
})

test('equal debt and pending refund cannot cancel each other for deactivation',t=>{
  const db=fixture(t)
  const id=register(db,'Original')
  const a=purchase(db,id,'P1'),b=purchase(db,id,'P2')
  pay(db,a,450)
  pay(db,b,300); pay(db,b,600)
  sendBack(db,b)
  assert.deepEqual(balance(db,id),{owed:450,due:450,net:0})
  assert.throws(()=>db.exec('UPDATE suppliers SET is_active=0'),/UNSETTLED_INVOICES/)
  assert.throws(()=>pay(db,b,451,'refund'),/exceeds/)
  pay(db,b,450,'refund');pay(db,a,450)
  db.exec("UPDATE suppliers SET name='New',is_active=0")
  assert.throws(()=>purchase(db,id,'P3'),/INACTIVE/)
  assert.equal(history(db,id).items[0].supplier_name,'Original')
  assert.deepEqual(balance(db,id),{owed:0,due:0,net:0})
  db.exec('UPDATE suppliers SET is_active=1')
  purchase(db,id,'P3')
  assert.equal(balance(db,id).owed,900)
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
})

test('purchase history is isolated, cursor ordered and supplier invoice references are scoped',t=>{
  const db=fixture(t)
  const a=register(db,'A'),b=register(db,'B')
  purchase(db,a,'P1','X')
  purchase(db,b,'P2','X')
  assert.throws(()=>purchase(db,a,'P3','x'),/already exists/)
  purchase(db,a,'P3')
  const first=history(db,a,null,1)
  assert.ok(first.more)
  purchase(db,a,'P4')
  const second=history(db,a,first.items[0].id,1)
  assert.deepEqual([first.items[0].invoice_no,second.items[0].invoice_no],['P3','P1'])
  assert.equal(second.more,false)
})

for(const edition of ['standard','pro']) for(const role of ['admin','manager','cashier']){
  test(edition+' '+role+' supplier access follows the existing policy',()=>{
    const state={status:'authenticated',user:{id:1,role},mustChangePassword:false}
    const permissions=createPermissionService({getStateForAuthorization:()=>state},createPolicy(edition==='standard',edition))
    for(const key of ['suppliers.manage','suppliers.balances','purchases.manage']){
      assert.equal(permissions.can(key),edition==='pro' && role!=='cashier')
    }
    state.status='locked'
    assert.equal(permissions.can('suppliers.manage'),false)
  })
}

test('Standard blocks protected actions while retaining Pro records for a later upgrade',t=>{
  const db=fixture(t)
  const id=register(db,'Retained')
  purchase(db,id,'P1')
  const original=history(db,id)
  const auth={getStateForAuthorization:()=>({status:'authenticated',user:{id:1,role:'admin'}})}
  const standard=createPermissionService(auth,createPolicy(true,'pro'))
  assert.throws(()=>{
    standard.requirePermission('suppliers.manage')
    db.exec("UPDATE suppliers SET name='Changed'")
  },/FORBIDDEN/)
  assert.throws(()=>standard.requirePermission('suppliers.balances'),/FORBIDDEN/)
  const pro=createPermissionService(auth,createPolicy(false,'pro'))
  pro.requirePermission('suppliers.balances')
  assert.equal(db.prepare('SELECT name FROM suppliers').get().name,'Retained')
  assert.deepEqual(history(db,id),original)
  assert.deepEqual(balance(db,id),{owed:900,due:0,net:900})
})
