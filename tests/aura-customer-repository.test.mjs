import { createCustomerReadService } from '../src/main/services/customerReadService.ts'
import { createPermissionService } from '../src/main/services/permissionService.ts'
import { createPolicy } from '../src/main/editionPolicy.ts'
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

function statusFixture(t, disk=false) {
  const {db,file,save} = fixture(t,false,disk)
  const repo = createCustomerRepository(db)
  const customer = save(input('01234567890'),admin).data
  const change = (expected,active,context=admin) => repo.setCustomerActive({expected,active},context)
  db.exec(`INSERT INTO products(id,name_en) VALUES(1,'Ring');
    INSERT INTO product_variants(id,product_id,unit_id,sku,cost_minor,price_minor)
      SELECT 1,1,id,'R',50,100 FROM units WHERE code='pcs';
    INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled)
      VALUES(1,1,'opening',10)`)
  function sale(no, conn=db) {
    const id=conn.prepare("INSERT INTO sales(invoice_no,customer_id,customer_name,user_id) VALUES(?,?,?,1)")
      .run(no,customer.id,customer.name).lastInsertRowid
    const movement=conn.prepare(`INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled)
      VALUES(1,1,'sale',-1)`).run().lastInsertRowid
    conn.prepare(`INSERT INTO sale_items(sale_id,variant_id,movement_id,sku,item_name,unit_code,quantity_scaled,
      unit_price_minor,unit_cost_minor,gross_minor) VALUES(?,1,?,'R','Ring','pcs',1,100,50,100)`).run(id,movement)
    return id
  }
  function pay(id,direction='receipt',amount=100) {
    db.prepare("INSERT INTO payments(sale_id,user_id,direction,method,amount_minor) VALUES(?,1,?,'cash',?)")
      .run(id,direction,amount)
  }
  function returned(id) {
    const move=db.prepare(`INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled)
      VALUES(1,1,'customer_return',1)`).run().lastInsertRowid
    db.prepare(`INSERT INTO sale_items(sale_id,variant_id,movement_id,original_item_id,sku,item_name,unit_code,
      quantity_scaled,unit_price_minor,unit_cost_minor,gross_minor)
      SELECT sale_id,variant_id,?,id,sku,item_name,unit_code,quantity_scaled,unit_price_minor,unit_cost_minor,gross_minor
      FROM sale_items WHERE sale_id=? AND original_item_id IS NULL`).run(move,id)
  }
  const history=()=>['sales','sale_items','stock_movements','payments','sale_balances','customer_balances']
    .map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY 1').all())
  return {db,file,repo,customer,change,sale,pay,returned,history}
}

test('archive and reactivate preserve identity, reserve phone and restrict checkout including stale selections',t=>{
  const {db,repo,customer,change,sale,pay,history}=statusFixture(t)
  pay(sale('A'))
  const lookup=()=>repo.lookupCustomers({search:'7890'}).data.items
  assert.equal(lookup()[0].id,customer.id)
  const before=history()
  const archived=change(customer,false).data
  assert.deepEqual(archived,{...customer,active:false})
  assert.deepEqual(lookup(),[])
  assert.deepEqual(repo.getCustomer(customer.id).data,archived)
  assert.deepEqual(change(archived,false).data,archived)
  assert.equal(change(customer,true).code,'STALE_RECORD')
  assert.equal(repo.saveCustomer(input(customer.phone),admin).code,'DUPLICATE_PHONE')
  assert.throws(()=>sale('stale'),/unavailable for checkout/)
  assert.deepEqual(change(archived,true).data,customer)
  assert.deepEqual(change(customer,true).data,customer)
  assert.deepEqual(history(),before)
  assert.equal(lookup()[0].id,customer.id)
  sale('B')
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
})

test('partial payments block deactivation until every minor unit is collected',t=>{
  const {db,customer,change,sale,pay,history}=statusFixture(t)
  const id=sale('A')
  pay(id,'receipt',99)
  const before=history()
  assert.equal(change(customer,false).code,'UNSETTLED_INVOICES')
  assert.throws(()=>db.exec('UPDATE customers SET is_active=0'),/Unsettled/)
  assert.deepEqual(history(),before)
  pay(id,'receipt',1)
  assert.equal(change(customer,false).data.active,false)
})

test('equal debt and pending refund never cancel for archival, refund alone still blocks',t=>{
  const {db,customer,change,sale,pay,returned}=statusFixture(t)
  const a=sale('A'), b=sale('B')
  pay(b)
  returned(b)
  assert.equal(db.prepare('SELECT balance_minor AS n FROM customer_balances').get().n,0)
  assert.equal(change(customer,false).code,'UNSETTLED_INVOICES')
  pay(a)
  assert.equal(change(customer,false).code,'UNSETTLED_INVOICES')
  pay(b,'refund')
  assert.equal(change(customer,false).data.active,false)
})

test('archived customers retain historical return and refund access, walk-in sales stay available',t=>{
  const {db,customer,change,sale,pay,returned,history}=statusFixture(t)
  const id=sale('A')
  pay(id)
  const archived=change(customer,false).data
  returned(id)
  pay(id,'refund')
  db.exec("INSERT INTO sales(invoice_no,user_id) VALUES('walk-in',1)")
  const before=history()
  assert.deepEqual(change(archived,true).data,customer)
  assert.deepEqual(history(),before)
})

test('status changes reject malformed, unauthorized, missing and stale requests before mutation',t=>{
  const {db,repo,customer,change}=statusFixture(t)
  const before=rows(db)
  for (const invalid of [null,{expected:customer,active:0},{expected:customer,active:false,userId:1},
    {expected:{...customer,id:0},active:true}]) {
    assert.equal(repo.setCustomerActive(invalid,admin).code,'INVALID_INPUT')
  }
  assert.equal(change({...customer,id:999},false).code,'NOT_FOUND')
  assert.equal(change({...customer,notes:null},false).code,'STALE_RECORD')
  assert.equal(change(customer,false,{...admin,actorId:2}).code,'FORBIDDEN')
  assert.equal(change(customer,false,{...admin,reauthorize:()=>!db.isTransaction}).code,'FORBIDDEN')
  assert.deepEqual(rows(db),before)
})

test('competing sale commits before retry and is included in the settlement check',t=>{
  const {db,file,customer,change,sale}=statusFixture(t,true)
  const other=new DatabaseSync(file)
  try {
    other.exec('BEGIN IMMEDIATE')
    sale('B',other)
    assert.equal(change(customer,false).code,'BUSY')
    assert.equal(db.isTransaction,false)
    other.exec('COMMIT')
    assert.equal(change(customer,false).code,'UNSETTLED_INVOICES')
    assert.equal(rows(db)[0].is_active,1)
  } finally {other.close()}
})

test('caller transactions and late failures preserve status in both directions',t=>{
  const {db,customer,change}=statusFixture(t)
  db.exec('BEGIN')
  assert.equal(change(customer,false).code,'BUSY')
  assert.equal(db.isTransaction,true)
  db.exec('ROLLBACK')
  let expected=customer
  for (const active of [false,true]) {
    const before=rows(db)
    db.exec("CREATE TEMP TRIGGER late AFTER UPDATE OF is_active ON customers BEGIN SELECT RAISE(FAIL,'private'); END")
    assert.deepEqual(change(expected,active),{ok:false,code:'FAILED'})
    assert.equal(db.isTransaction,false)
    assert.deepEqual(rows(db),before)
    db.exec('DROP TRIGGER late')
    expected=change(expected,active).data
    assert.equal(expected.active,active)
  }
})

test('schema 16 upgrade preserves existing archived invoice assignments and enforces future checkout',t=>{
  const {db}=fixture(t,true)
  db.exec(backupMigrations[15].sql)
  db.exec(`PRAGMA user_version=16;
    INSERT INTO customers(name,is_active) VALUES('Archived',0);
    INSERT INTO sales(invoice_no,user_id,customer_id,customer_name) VALUES('old',1,1,'Original')`)
  const before=db.prepare('SELECT * FROM sales').all()
  runMigrations(db)
  assert.ok(db.prepare('PRAGMA user_version').get().user_version>=17)
  assert.throws(()=>db.exec("INSERT INTO sales(invoice_no,user_id,customer_id,customer_name) VALUES('new',1,1,'Archived')"),/unavailable/)
  assert.deepEqual(db.prepare('SELECT * FROM sales').all(),before)
  assert.equal(rows(db)[0].is_active,0)
})

test('financial reads distinguish unknown customers, empty history and zero debt',t=>{
  const {repo,customer:{id}}=statusFixture(t)
  assert.deepEqual(repo.getCustomerBalance(id),{ok:true,data:{customerId:id,owedMinor:0,refundDueMinor:0,balanceMinor:0}})
  assert.deepEqual(repo.getCustomerInvoices({customerId:id}),{ok:true,data:{items:[],more:false}})
  assert.equal(repo.getCustomerBalance(999).code,'NOT_FOUND')
  assert.equal(repo.getCustomerInvoices({customerId:999}).code,'NOT_FOUND')
})

test('split receipts, returns and partial refunds remain distinct even at zero net balance',t=>{
  const {repo,customer,sale,pay,returned,history}=statusFixture(t)
  const customerId=customer.id
  const a=sale('A'), b=sale('B')
  pay(a,'receipt',20)
  pay(a,'receipt',10)
  pay(b,'receipt',40)
  pay(b,'receipt',60)
  returned(b)
  const totals=(owedMinor,refundDueMinor,balanceMinor)=>assert.deepEqual(repo.getCustomerBalance(customerId).data,
    {customerId,owedMinor,refundDueMinor,balanceMinor})
  totals(70,100,-30)
  pay(b,'refund',30)
  totals(70,70,0)
  const before=history()
  const page=repo.getCustomerInvoices({customerId}).data
  assert.equal(page.more,false)
  const [refund,debt]=page.items
  assert.deepEqual(refund,{id:b,invoiceNo:'B',customerId,customerName:customer.name,createdAt:before[0][1].created_at,
    soldMinor:100,returnedMinor:100,receivedMinor:100,refundedMinor:30,netMinor:0,paidMinor:70,balanceMinor:-70})
  assert.equal(debt.balanceMinor,70)
  assert.equal(debt.paidMinor,30)
  assert.deepEqual(history(),before)
  pay(b,'refund',70)
  totals(70,0,70)
  pay(a,'receipt',70)
  totals(0,0,0)
})

test('archived accounts retain original invoice names and historical refund obligations',t=>{
  const {repo,customer,sale,pay,returned,change}=statusFixture(t)
  const id=sale('ARCH')
  pay(id)
  const updated=repo.saveCustomer(edit(customer,{name:'Changed'}),admin).data
  assert.equal(change(updated,false).ok,true)
  returned(id)
  assert.equal(repo.getCustomerBalance(customer.id).data.refundDueMinor,100)
  const item=repo.getCustomerInvoices({customerId:customer.id}).data.items[0]
  assert.equal(item.customerName,customer.name)
  assert.equal(item.balanceMinor,-100)
})

test('history isolates customers and walk-ins with stable exclusive cursors across inserts',t=>{
  const {repo,customer,sale,db}=statusFixture(t)
  const customerId=customer.id
  const other=repo.saveCustomer(input(null),admin).data
  const first=sale('A')
  const foreign=db.prepare("INSERT INTO sales(invoice_no,customer_id,customer_name,user_id) VALUES('X',?,?,1)")
    .run(other.id,other.name).lastInsertRowid
  db.exec("INSERT INTO sales(invoice_no,user_id) VALUES('walk-in',1)")
  const next=sale('B')
  const page=repo.getCustomerInvoices({customerId,limit:1}).data
  assert.equal(page.more,true)
  assert.equal(page.items[0].id,next)
  sale('C')
  for(const beforeId of [next,foreign]) {
    const rest=repo.getCustomerInvoices({customerId,beforeId,limit:1}).data
    assert.deepEqual(rest.items.map(row=>row.id),[first])
    assert.equal(rest.more,false)
  }
  assert.deepEqual(repo.getCustomerInvoices({customerId,beforeId:first}).data,{items:[],more:false})
  assert.equal(repo.getCustomerBalance(other.id).data.balanceMinor,0)
  assert.equal(repo.getCustomerBalance(customerId).data.balanceMinor,300)
})

test('pagination defaults, maximum and malformed financial filters',t=>{
  const {repo,customer,db}=statusFixture(t)
  const customerId=customer.id
  const insert=db.prepare('INSERT INTO sales(invoice_no,customer_id,customer_name,user_id) VALUES(?,?,?,1)')
  for(let i=0;i<101;i++) insert.run('P'+i,customerId,customer.name)
  assert.equal(repo.getCustomerInvoices({customerId}).data.items.length,25)
  const page=repo.getCustomerInvoices({customerId,limit:100}).data
  assert.equal(page.items.length,100)
  assert.equal(page.more,true)
  let read=false
  for(const invalid of [null,{},[],{customerId,limit:0},{customerId,limit:101},{customerId,beforeId:null},
    {customerId,beforeId:-1},{customerId,offset:0},{customerId,actorId:1},{get customerId(){read=true}}]) {
    assert.equal(repo.getCustomerInvoices(invalid).code,'INVALID_INPUT')
  }
  assert.equal(read,false)
  for(const id of [null,0,-1,1.5,2**53,'1']) {
    assert.equal(repo.getCustomerBalance(id).code,'INVALID_INPUT')
    assert.equal(repo.getCustomerInvoices({customerId:id}).code,'INVALID_INPUT')
  }
})

test('inconsistent views and unsafe financial values fail closed without leaking SQL',t=>{
  const {db,repo,customer,sale}=statusFixture(t)
  sale('A')
  const customerId=customer.id
  db.exec('BEGIN')
  assert.equal(repo.getCustomerBalance(customerId).data.balanceMinor,100)
  assert.equal(db.isTransaction,true)
  db.exec('ROLLBACK')
  for(const amount of ['99','9007199254740992']) {
    db.exec(`CREATE TEMP VIEW sale_balances AS SELECT id sale_id,customer_id,
      ${amount} net_minor,0 paid_minor,${amount} balance_minor FROM sales`)
    assert.deepEqual(repo.getCustomerBalance(customerId),{ok:false,code:'FAILED'})
    assert.deepEqual(repo.getCustomerInvoices({customerId}),{ok:false,code:'FAILED'})
    db.exec('DROP VIEW temp.sale_balances')
  }
})

for(const edition of ['standard','pro']) test(edition+' financial access requires live management and invoice permissions',t=>{
  const {db,customer,sale}=statusFixture(t)
  sale('A')
  const policy=createPolicy(edition==='standard',edition)
  const features={...policy.info.features}
  let state={status:'authenticated',user:{role:'cashier',id:2},mustChangePassword:false}
  const permissions=createPermissionService({getStateForAuthorization:()=>state},{...policy,info:{...policy.info,features}})
  const service=createCustomerReadService(db,permissions)
  function deny(){
    assert.deepEqual(service.getCustomerBalance(customer.id),{ok:false,code:'FORBIDDEN'})
    assert.deepEqual(service.getCustomerInvoices({customerId:customer.id}),{ok:false,code:'FORBIDDEN'})
  }
  deny()
  for(const role of ['admin','manager']) {
    state={...state,user:{role,id:1}}
    assert.equal(service.getCustomerBalance(customer.id).data.owedMinor,100)
    assert.equal(service.getCustomerInvoices({customerId:customer.id}).data.items.length,1)
  }
  for(const feature of ['customers','invoices']) {
    features[feature]=false
    deny()
    features[feature]=true
  }
  state={status:'locked'}
  deny()
})

test('multiple discounted lines and split payments are aggregated independently',t=>{
  const {db,repo,customer,sale,pay}=statusFixture(t)
  const id=sale('Discount')
  const movement=db.prepare(`INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled)
    VALUES(1,1,'sale',-2)`).run().lastInsertRowid
  db.prepare(`INSERT INTO sale_items(sale_id,variant_id,movement_id,sku,item_name,unit_code,
    quantity_scaled,unit_price_minor,unit_cost_minor,gross_minor,discount_minor)
    VALUES(?,1,?,'R','Ring','pcs',2,100,50,200,25)`).run(id,movement)
  pay(id,'receipt',100)
  pay(id,'receipt',75)
  const before=repo.getCustomerInvoices({customerId:customer.id}).data.items[0]
  assert.equal(before.soldMinor,275)
  assert.equal(before.receivedMinor,175)
  assert.equal(before.balanceMinor,100)
  assert.equal(repo.getCustomerBalance(customer.id).data.owedMinor,100)
})
