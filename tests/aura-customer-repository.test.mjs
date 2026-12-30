import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { runMigrations, backupMigrations } from '../src/main/database/migrate.ts'
import { createCustomerRepository } from '../src/main/database/customerRepository.ts'
import { normalizeCustomerPhone, inspectCustomerPhones } from '../src/main/database/customerPhone.ts'

const admin = { actorId:1, reauthorize:() => true }
const input = phone => ({ mode:'create', values:{ name:'  أحمد Ali  ', phone, address:'  ', notes:'  VIP ' } })
const rows = db => db.prepare('SELECT * FROM customers ORDER BY id').all()
function fixture(t, legacy=false, disk=false) {
  const dir = disk ? mkdtempSync(join(tmpdir(),'aura-phone-')) : null
  const file = dir ? join(dir,'shop.db') : ':memory:'
  const db = new DatabaseSync(file)
  t.after(() => {
    db.close()
    if (dir) rmSync(dir,{recursive:true,force:true,maxRetries:5})
  })
  db.exec('PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF')
  for (const m of backupMigrations.slice(0,15)) db.exec(m.sql)
  db.exec(`PRAGMA user_version=15;
    INSERT INTO users(id,role_id,username,display_name,password_hash)
    SELECT 1,id,'owner','Owner','fixture' FROM roles WHERE code='admin';
    INSERT INTO users(id,role_id,username,display_name,password_hash)
    SELECT 2,id,'clerk','Clerk','fixture' FROM roles WHERE code='cashier'`)
  if (!legacy) runMigrations(db)
  return { db, file, save:createCustomerRepository(db).saveCustomer }
}

test('registration trims names, preserves zeros and reserves archived numbers across scripts', t => {
  const { db, save } = fixture(t)
  const first = save(input(' ٠١٢ ٣٤٥٦-٧٨٩٠ '),admin)
  assert.equal(first.ok,true)
  assert.deepEqual(first.data,{ id:1,name:'أحمد Ali',phone:'01234567890',address:null,notes:'VIP',
    active:true,createdAt:rows(db)[0].created_at })
  db.exec('UPDATE customers SET is_active=0')
  for (const phone of ['01234567890','۰۱۲۳۴۵۶۷۸۹۰']) assert.equal(save(input(phone),admin).code,'DUPLICATE_PHONE')
  assert.equal(save(input('0020-1234567890'),admin).data.phone,'+201234567890')
  assert.equal(save(input('+٢٠١٢٣٤٥٦٧٨٩٠'),admin).code,'DUPLICATE_PHONE')
  for (const phone of [null,'','  ']) assert.equal(save(input(phone),admin).data.phone,null)
  assert.equal(rows(db).length,5)
})

test('registration rejects invalid fields and does not execute accessors', t => {
  const { db, save } = fixture(t)
  for (const phone of [1234567,'+012345678','+ 1234567','123456','1234567890123456','0000000','123--4567','1234567\0']) {
    assert.equal(save(input(phone),admin).code,'INVALID_PHONE')
  }
  for (const extra of [{name:'\u200b'}, {name:'x'.repeat(151)}, {address:'a'.repeat(301)},
    {notes:'x'.repeat(1001)}, {actorId:1}, {active:false}]) {
    const draft = input(null)
    Object.assign(draft.values,extra)
    assert.equal(save(draft,admin).code,'INVALID_INPUT')
  }
  const draft = input(null)
  Object.defineProperty(draft.values,'phone',{get(){ throw Error('accessed') }})
  assert.equal(save(draft,admin).code,'INVALID_INPUT')
  assert.equal(save({...input(null),mode:'edit'},admin).code,'INVALID_INPUT')
  assert.equal(rows(db).length,0)
})

test('v15 upgrade preserves IDs, archived status, names and linked invoices', t => {
  const {db} = fixture(t,true)
  db.exec(`INSERT INTO customers(name,phone,is_active) VALUES('A','٠١٢-٣٤٥٦٧٨٩٠',0),('B','۰۰۲۰ ۱۲۳۴۵۶۷۸۹۰',1),('C',' ',1);
    INSERT INTO sales(invoice_no,customer_id,customer_name,user_id) VALUES('A1',1,'Old name',1)`)
  runMigrations(db)
  runMigrations(db)
  assert.deepEqual(rows(db).map(r=>[r.id,r.name,r.phone,r.is_active]),[[1,'A','01234567890',0],[2,'B','+201234567890',1],[3,'C',null,1]])
  assert.equal(db.prepare('SELECT customer_name FROM sales WHERE customer_id=1').get().customer_name,'Old name')
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
})

for (const [label,phones] of [['invalid',['012-3456789','123x4567']],['duplicate',['0123456789','٠١٢ ٣٤٥٦٧٨٩']]]) {
  test(label + ' legacy data rolls back the entire migration',t=>{
    const {db} = fixture(t,true)
    for (const phone of phones) db.prepare("INSERT INTO customers(name,phone) VALUES('A',?)").run(phone)
    const before = rows(db)
    assert.throws(()=>runMigrations(db),/constraint/i)
    assert.deepEqual(rows(db),before)
    assert.equal(db.prepare('PRAGMA user_version').get().user_version,15)
    assert.equal(db.prepare("SELECT count(*) n FROM sqlite_schema WHERE name IN ('customer_phone_stage_016','uq_customers_phone_present')").get().n,0)
    db.exec("UPDATE customers SET phone='7654321' WHERE id=2")
    runMigrations(db)
    assert.equal(rows(db)[0].phone,'0123456789')
  })
}

test('legacy and registration rules agree at formatting and length boundaries', t=>{
  const {db} = fixture(t,true)
  for (const raw of ['1234567','+123456789012345','00 44 1234567','۱۲۳۴۵۶۷','  ','+123456','0001234567',
    '012-3456-',' 1234567\0x','1234567\n','123  4567','-1234567','123- 4567','++1234567',' '.repeat(41)]) {
    db.exec('SAVEPOINT example')
    try {
      db.prepare("INSERT INTO customers(name,phone) VALUES('B',?)").run(raw)
      const apply = () => db.exec(backupMigrations[15].sql)
      const key = normalizeCustomerPhone(raw)
      if (key === undefined) assert.throws(apply,/constraint/i,JSON.stringify(raw))
      else { apply(); assert.equal(rows(db)[0].phone,key) }
    } finally { db.exec('ROLLBACK TO example; RELEASE example') }
  }
})

test('direct database inserts and updates cannot bypass canonical uniqueness',t=>{
  const {db,save} = fixture(t)
  save(input('1234567'),admin)
  save(input(null),admin)
  for (const phone of ['1234567','١٢٣٤٥٦٧','123-4567','001234567','+01234567','']) {
    assert.throws(()=>db.prepare("INSERT INTO customers(name,phone) VALUES('A',?)").run(phone))
    assert.throws(()=>db.prepare('UPDATE customers SET phone=? WHERE id=2').run(phone))
  }
  assert.equal(rows(db).length,2)
})

test('read-only preflight reports only conflicting IDs, including inactive owners',t=>{
  const {db,file} = fixture(t,true,true)
  db.exec("INSERT INTO customers(name,phone,is_active) VALUES('A','1234567',0),('B','١٢٣٤٥٦٧',1),('C','invalid',1)")
  const before = rows(db)
  const expected = {invalidIds:[3],duplicateIds:[[1,2]]}
  assert.deepEqual(inspectCustomerPhones(db),expected)
  const result=spawnSync(process.execPath,[fileURLToPath(new URL('../scripts/check-customer-phones.mjs',import.meta.url)),file],{encoding:'utf8'})
  assert.equal(result.status,1)
  assert.deepEqual(JSON.parse(result.stdout),expected)
  assert.deepEqual(rows(db),before)
})

test('authorization under lock, caller transaction and late failure preserve customers',t=>{
  const {db,save} = fixture(t)
  let locked=false
  assert.equal(save(input(null),{actorId:1,reauthorize(){locked=db.isTransaction;return false}}).code,'FORBIDDEN')
  assert.equal(locked,true)
  for (const actorId of [2,99]) assert.equal(save(input(null),{...admin,actorId}).code,'FORBIDDEN')
  db.exec('BEGIN')
  assert.equal(save(input(null),admin).code,'BUSY')
  assert.equal(db.isTransaction,true)
  db.exec("ROLLBACK; CREATE TEMP TRIGGER late AFTER INSERT ON customers BEGIN SELECT RAISE(FAIL,'private'); END")
  assert.deepEqual(save(input(null),admin),{ok:false,code:'FAILED'})
  assert.equal(db.isTransaction,false)
  assert.deepEqual(rows(db),[])
})

test('contending registration retries against the committed unique index', t=>{
  const {db,file,save} = fixture(t,false,true)
  const other = new DatabaseSync(file)
  try {
    other.exec("BEGIN IMMEDIATE; INSERT INTO customers(name,phone) VALUES('B','1234567')")
    assert.equal(save(input('١٢٣٤٥٦٧'),admin).code,'BUSY')
    other.exec('COMMIT')
    assert.equal(save(input('١٢٣٤٥٦٧'),admin).code,'DUPLICATE_PHONE')
    assert.equal(rows(db).length,1)
  } finally { other.close() }
})

function edit(expected, changes = {}) {
  const { name, phone, address, notes } = expected
  return { mode:'edit', expected, values:{ name, phone, address, notes, ...changes } }
}

test('profile edits normalize all fields and retain identity and creation time', t => {
  const { db, save } = fixture(t)
  const old = save(input('01234567890'),admin).data
  const result = save(edit(old, { name:'  منى Mona ', phone:'٠١٢ ٣٤٥٦-٧٨٩٠', address:'  Alexandria ', notes:' ' }),admin)
  assert.deepEqual(result,{ok:true,data:{...old,name:'منى Mona',address:'Alexandria',notes:null}})
  const updated = save(edit(result.data,{phone:'۰۰۲۰ ۱۲۳۴۵۶۷۸۹۰'}),admin).data
  assert.equal(updated.phone,'+201234567890')
  assert.equal(save(edit(updated,{phone:''}),admin).data.phone,null)
  assert.equal(rows(db).length,1)
})

test('edits cannot claim another active or archived customer phone', t => {
  const { db,save } = fixture(t)
  const target = save(input(null),admin).data
  const owner = save(input('01234567890'),admin).data
  for (const active of [1,0]) {
    db.prepare('UPDATE customers SET is_active=? WHERE id=?').run(active,owner.id)
    const before = rows(db)
    assert.equal(save(edit(target,{name:'Changed',phone:'٠١٢٣٤٥٦٧٨٩٠'}),admin).code,'DUPLICATE_PHONE')
    assert.deepEqual(rows(db),before)
  }
  assert.equal(save(edit(owner),admin).code,'STALE_RECORD')
  assert.equal(save(edit({...owner,active:false}),admin).code,'INACTIVE')
  assert.equal(save(edit({...owner,id:999}),admin).code,'NOT_FOUND')
})

test('all snapshot fields participate in optimistic concurrency including nulls', t => {
  const { db,save } = fixture(t)
  const old = save(input(null),admin).data
  const before = rows(db)
  for (const patch of [{name:'Else'},{address:''},{notes:null},{phone:'1234567'},{active:false},{createdAt:'old'}]) {
    assert.equal(save(edit({...old,...patch},{name:'Overwrite'}),admin).code,'STALE_RECORD')
  }
  assert.deepEqual(rows(db),before)
})

test('competing editors see BUSY then STALE_RECORD and must reload', t => {
  const { db, file,save } = fixture(t,false,true)
  const first = save(input(null),admin).data
  const other = new DatabaseSync(file)
  try {
    const repo = createCustomerRepository(other)
    const loaded = repo.getCustomer(first.id).data
    const pending = edit(loaded,{address:'Second'})
    db.exec('BEGIN IMMEDIATE')
    assert.equal(repo.saveCustomer(pending,admin).code,'BUSY')
    db.exec('ROLLBACK')
    const winner = save(edit(first,{notes:'First'}),admin).data
    assert.equal(repo.saveCustomer(pending,admin).code,'STALE_RECORD')
    assert.deepEqual(repo.getCustomer(first.id).data,winner)
    const fresh = repo.getCustomer(first.id).data
    assert.deepEqual(repo.saveCustomer(edit(fresh,{address:'Second'}),admin).data,{...winner,address:'Second'})
  } finally { other.close() }
})

test('malformed snapshots, extra fields, invalid values and denied edits are harmless', t => {
  const { db,save } = fixture(t)
  const old = save(input(null),admin).data
  const before = rows(db)
  const request = edit(old,{name:'Edited'})
  let accessed = false
  for (const expected of [null,{}, {...old,id:0}, {...old,active:1}, {...old,notes:42},
    {...old,actorId:1}, {...old,get phone(){ accessed=true; return null }}, new Proxy(old,{})]) {
    assert.equal(save({...request,expected},admin).code,'INVALID_INPUT')
  }
  assert.equal(accessed,false)
  for (const patch of [{name:' '},{name:'\u200b'},{id:4},{active:false},{address:'x'.repeat(301)},
    {notes:'x'.repeat(1001)},{notes:'a\0b'}]) assert.equal(save(edit(old,patch),admin).code,'INVALID_INPUT')
  assert.equal(save(edit(old,{phone:'12x'}),admin).code,'INVALID_PHONE')
  assert.equal(save(request,{...admin,actorId:2}).code,'FORBIDDEN')
  assert.equal(save(request,{...admin,reauthorize:()=>!db.isTransaction}).code,'FORBIDDEN')
  assert.deepEqual(rows(db),before)
})

test('edits preserve caller transactions and roll back late errors and unexpected trigger changes', t => {
  const { db,save } = fixture(t)
  const old = save(input('1234567'),admin).data
  const before = rows(db)
  const request = edit(old,{name:'Edited',phone:'7654321'})
  db.exec('BEGIN')
  assert.equal(save(request,admin).code,'BUSY')
  assert.equal(db.isTransaction,true)
  db.exec('ROLLBACK')
  for (const sql of ["SELECT RAISE(FAIL,'internal detail')","UPDATE customers SET notes='unexpected' WHERE id=NEW.id"]) {
    db.exec(`CREATE TEMP TRIGGER late_edit AFTER UPDATE OF name ON customers BEGIN ${sql}; END`)
    assert.deepEqual(save(request,admin),{ok:false,code:'FAILED'})
    assert.equal(db.isTransaction,false)
    assert.deepEqual(rows(db),before)
    db.exec('DROP TRIGGER late_edit')
  }
  assert.equal(save(request,admin).ok,true)
})

test('renaming a customer preserves the invoice, item, payment, stock and debt after reopen', t => {
  const {db,file,save} = fixture(t,false,true)
  const old = save(input('1234567'),admin).data
  db.prepare("INSERT INTO sales(invoice_no,customer_id,customer_name,user_id) VALUES('S1',?,?,1)").run(old.id,old.name)
  db.exec(`INSERT INTO products(id,name_en) VALUES(1,'Ring');
    INSERT INTO product_variants(id,product_id,unit_id,sku,cost_minor,price_minor)
      SELECT 1,1,id,'R',50,100 FROM units WHERE code='pcs';
    INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled)
      VALUES(1,1,'opening',3),(1,1,'sale',-2);
    INSERT INTO sale_items(sale_id,variant_id,movement_id,sku,item_name,unit_code,quantity_scaled,unit_price_minor,unit_cost_minor,gross_minor)
      VALUES(1,1,2,'R','Ring','pcs',2,100,50,200);
    INSERT INTO payments(sale_id,user_id,direction,method,amount_minor) VALUES(1,1,'receipt','cash',80)`)
  const history = conn => ['sales','sale_items','payments','stock_movements','sale_balances','customer_balances']
    .map(table => conn.prepare('SELECT * FROM '+table+' ORDER BY 1').all())
  const before = history(db)
  assert.equal(before.at(-1)[0].balance_minor,120)
  assert.equal(save(edit(old,{name:'New name',phone:'7654321'}),admin).ok,true)
  const reopened = new DatabaseSync(file,{readOnly:true})
  try {
    assert.equal(rows(reopened)[0].name,'New name')
    assert.equal(reopened.prepare('SELECT customer_name FROM sales').get().customer_name,old.name)
    assert.deepEqual(history(reopened),before)
    assert.deepEqual(reopened.prepare('PRAGMA foreign_key_check').all(),[])
  } finally { reopened.close() }
})
