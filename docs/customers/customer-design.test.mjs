import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { runMigrations } from '../../src/main/database/migrate.ts'
import { createPolicy } from '../../src/main/editionPolicy.ts'
import { createPermissionService } from '../../src/main/services/permissionService.ts'
import { digits, phoneKey, nameKey, summary, history, deactivate } from './reference.mjs'

function setup(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec('PRAGMA foreign_keys=ON')
  runMigrations(db)
  db.exec(`INSERT INTO customers(name,phone) VALUES('مُحَمَّد','01234567890'),('Alex %_ Shop',NULL);
    INSERT INTO users(id,role_id,username,display_name,password_hash)
      SELECT 1,id,'owner','Owner','fixture' FROM roles WHERE code='admin';
    INSERT INTO products(id,name_en) VALUES(1,'Ring');
    INSERT INTO product_variants(id,product_id,unit_id,sku,cost_minor,price_minor)
      SELECT 1,1,id,'R',50,100 FROM units WHERE code='pcs'`)
  return db
}

test('phone keys preserve local zeros, handle both digit sets and validate formatting', () => {
  for (const raw of ['۰۱۲۳۴۵۶۷۸۹۰','٠١٢ ٣٤٥٦-٧٨٩٠','01234567890']) {
    assert.equal(phoneKey(raw),'01234567890')
  }
  assert.equal(phoneKey('0020 1234567890'), phoneKey('+20-1234567890'))
  for (const raw of [null,'','  ']) assert.equal(phoneKey(raw),null)
  for (const raw of ['+012345678','123456','1234567890123456','0000000','123+4567','01abc234567','1234567\n',42]) {
    assert.throws(() => phoneKey(raw), /INVALID_PHONE/)
  }
})

test('proposed unique index reserves archived numbers and allows repeated names and missing phones', t => {
  const db = setup(t)
  db.exec('CREATE UNIQUE INDEX proposed_phone ON customers(phone) WHERE phone IS NOT NULL')
  assert.equal(db.prepare(deactivate).run(1).changes,1)
  const insert = db.prepare('INSERT INTO customers(name,phone) VALUES(?,?)')
  assert.throws(() => insert.run('Other',phoneKey('٠١٢-٣٤٥٦٧٨٩٠')), /UNIQUE/)
  insert.run('Other',null)
  insert.run('Other',null)
  assert.equal(db.prepare('UPDATE customers SET is_active=1 WHERE id=1').run().changes,1)
})

test('literal Arabic, English and partial phone searches respect active status', t => {
  const db = setup(t)
  db.function('name_key', nameKey)
  const query = db.prepare(`SELECT id FROM customers WHERE is_active=1 AND
    (instr(name_key(name),?)>0 OR (?<>'' AND instr(phone,?)>0)) ORDER BY name_key(name),id`)
  function ids(raw) {
    const key = digitsOnly(raw)
    return query.all(nameKey(raw),key,key).map(row => row.id)
  }
  function digitsOnly(raw) {
    const text = digits(raw)
    return /^[0-9]+$/.test(text) ? text : ''
  }
  for (const q of ['محـمد','محمد','٠١٢']) assert.deepEqual(ids(q),[1])
  for (const q of ['ALEX','%_']) assert.deepEqual(ids(q),[2])
  db.prepare(deactivate).run(1)
  assert.deepEqual(ids('محمد'),[])
})

test('separate debts and refunds block archival until settled and invoice names survive edits', t => {
  const db = setup(t)
  const balance = db.prepare(summary)
  assert.equal(balance.get(999),undefined)
  assert.equal(balance.get(1).balanceMinor,0)
  db.exec(`
    INSERT INTO sales(invoice_no,customer_id,customer_name,user_id)
      VALUES('A',1,'Original',1),('B',1,'Original',1),('C',2,'Other',1);
    INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled)
      VALUES(1,1,'opening',3),(1,1,'sale',-2),(1,1,'sale',-1);
    INSERT INTO sale_items(sale_id,variant_id,movement_id,sku,item_name,unit_code,quantity_scaled,unit_price_minor,unit_cost_minor,gross_minor)
      VALUES(1,1,2,'R','Ring','pcs',2,100,50,200),(2,1,3,'R','Ring','pcs',1,100,50,100);
    INSERT INTO payments(sale_id,user_id,direction,method,amount_minor)
      VALUES(1,1,'receipt','cash',40),(1,1,'receipt','card',60),(2,1,'receipt','cash',100);
    INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled)
      VALUES(1,1,'customer_return',1);
    INSERT INTO sale_items(sale_id,variant_id,movement_id,original_item_id,sku,item_name,unit_code,quantity_scaled,unit_price_minor,unit_cost_minor,gross_minor)
      VALUES(2,1,4,2,'R','Ring','pcs',1,100,50,100);
    UPDATE customers SET name='Renamed' WHERE id=1;`)
  assert.deepEqual({...balance.get(1)}, {customerId:1,owedMinor:100,refundDueMinor:100,balanceMinor:0})
  assert.equal(db.prepare(deactivate).run(1).changes,0)
  db.exec(`INSERT INTO payments(sale_id,user_id,direction,method,amount_minor)
    VALUES(1,1,'receipt','cash',100),(2,1,'refund','cash',100)`)
  assert.equal(db.prepare(deactivate).run(1).changes,1)
  const page = db.prepare(history)
  const latest = page.get(1,null,null,1)
  assert.equal(latest.invoiceNo,'B')
  assert.equal(page.get(1,latest.id,latest.id,1).invoiceNo,'A')
  assert.deepEqual(page.all(1,null,null,10).map(r => r.customerName),['Original','Original'])
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
})

for (const edition of ['standard','pro']) test(edition + ' customer access and credit policy', () => {
  const access = createPolicy(edition === 'standard',edition)
  for (const role of ['admin','manager','cashier']) {
    const permissions = createPermissionService({
      getStateForAuthorization: () => ({status:'authenticated',user:{id:1,role},mustChangePassword:false})
    },access)
    assert.ok(permissions.can('customers.lookup'))
    assert.equal(permissions.can('customers.manage'),role !== 'cashier')
    assert.doesNotThrow(() => permissions.requireCheckout(0,null))
    assert.throws(() => permissions.requireCheckout(10,null))
    if (edition === 'pro' && role !== 'cashier') assert.doesNotThrow(() => permissions.requireCheckout(10,1))
    else assert.throws(() => permissions.requireCheckout(10,1))
  }
})
