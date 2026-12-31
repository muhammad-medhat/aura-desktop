import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync,rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { runMigrations,backupMigrations } from '../src/main/database/migrate.ts'
import { normalizeSupplierPhone,inspectSupplierPhones } from '../src/main/database/supplierPhone.ts'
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
    for(const m of backupMigrations.slice(0,17)) db.exec(m.sql)
    db.exec('PRAGMA user_version=17')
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

test('normalize three digit sets, preserve local zero and reject malformed values',()=>{
  assert.equal(normalizeSupplierPhone('٠١٠ ۱۲۳۴-5678'),'01012345678')
  assert.equal(normalizeSupplierPhone('۰۰۲۰ ١٠١٢٣٤٥٦٧٨'),'+201012345678')
  assert.equal(normalizeSupplierPhone('  '),null)
  for(const s of ['+001234567','0000000','+ 1234567','1--234567','123456','1234567890123456','١٢٣٤٥٦٧\0x',7,undefined]){
    assert.equal(normalizeSupplierPhone(s),undefined)
  }
})

test('registration cleans fields, permits repeated names and nulls and separates customer ownership',t=>{
  const {db,saveSupplier}=setup(t)
  db.exec("INSERT INTO customers(name,phone) VALUES('Other','+201012345678')")
  const r=ok(saveSupplier(draft('٠٠٢٠ ١٠١٢٣٤٥٦٧٨')))
  assert.deepEqual(r,{id:1,name:'نور Noor',phone:'+201012345678',address:null,notes:'Main',active:true,createdAt:rows(db)[0].created_at})
  db.exec('UPDATE suppliers SET is_active=0')
  fail(saveSupplier(draft('+20-1012345678')),'DUPLICATE_PHONE')
  ok(saveSupplier(draft(null)))
  ok(saveSupplier(draft('   ')))
  assert.equal(rows(db).length,3)
})

test('reject spoofed input, invisible names and invalid numbers without calling getters',t=>{
  const {db,saveSupplier}=setup(t)
  let calls=0
  const input=draft(null)
  for(const bad of [null,{...input,userId:1},{mode:'edit',values:input.values},new Proxy(input,{}),
    {mode:'create',get values(){calls++;return input.values}},
    ...[{name:'\u200b'},{name:'x'.repeat(151)},{notes:'a'.repeat(1001)},{address:'a'.repeat(301)},
      {is_active:0}].map(fields=>({...input,values:{...input.values,...fields}}))]) fail(saveSupplier(bad),'INVALID_INPUT')
  fail(saveSupplier(draft('01234567x')),'INVALID_PHONE')
  assert.equal(calls,0)
  assert.deepEqual(rows(db),[])
})

test('migration preserves purchase snapshots, archived state and IDs and can run twice',t=>{
  const {db,saveSupplier}=setup(t,true)
  fail(saveSupplier(draft(null)),'FAILED')
  db.exec(`INSERT INTO suppliers(id,name,phone,is_active) VALUES(8,'A','٠١٢ ۳۴۵۶۷۸۹',0),(9,'B','  ',1),(10,'C','0020-12345678',1);
    INSERT INTO purchases(invoice_no,supplier_id,supplier_name,user_id) VALUES('P1',8,'Earlier',1)`)
  const before=rows(db)
  runMigrations(db)
  runMigrations(db)
  assert.deepEqual(rows(db).map(r=>({...r})),before.map((r,i)=>({...r,phone:['0123456789',null,'+2012345678'][i]})))
  assert.equal(db.prepare('SELECT supplier_name FROM purchases').get().supplier_name,'Earlier')
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
})

for(const phone of ['+20 12345678','0123','1234567\0suffix','1234567--89','0'.repeat(41)]){
  test('bad legacy data leaves schema 17 and the original records intact '+JSON.stringify(phone.slice(0,5)),t=>{
    const {db}=setup(t,true)
    db.exec("INSERT INTO suppliers(name,phone) VALUES('A','٠٠٢٠١٢٣٤٥٦٧٨')")
    db.prepare("INSERT INTO suppliers(name,phone,is_active) VALUES('B',?,0)").run(phone)
    const prior=rows(db)
    assert.throws(()=>runMigrations(db))
    assert.equal(db.isTransaction,false)
    assert.equal(db.prepare('PRAGMA user_version').get().user_version,17)
    assert.deepEqual(rows(db),prior)
    assert.equal(db.prepare("SELECT count(*) n FROM sqlite_schema WHERE name='supplier_phone_stage_018' OR name='uq_suppliers_phone_present'").get().n,0)
  })
}

test('read-only diagnostic identifies invalid and colliding rows without printing names or phones',t=>{
  const {db,file}=setup(t,true)
  db.exec("INSERT INTO suppliers(name,phone) VALUES('Private','٠١٢٣٤٥٦٧٨٩'),('Private','0123456789'),('Private','bad')")
  const expected={invalidIds:[3],duplicateIds:[[1,2]]}
  assert.deepEqual(inspectSupplierPhones(db),expected)
  db.prepare('UPDATE suppliers SET notes=? WHERE id=1').run('x'.repeat(1001))
  db.prepare('UPDATE suppliers SET address=? WHERE id=2').run('a'.repeat(301))
  db.prepare('UPDATE suppliers SET name=? WHERE id=3').run('\u200b')
  const cli=fileURLToPath(new URL('../scripts/check-supplier-phones.mjs',import.meta.url))
  const r=spawnSync(process.execPath,[cli,file],{encoding:'utf8'})
  assert.equal(r.status,1)
  assert.deepEqual(JSON.parse(r.stdout),{...expected,invalidProfileIds:[1,2,3]})
  assert.doesNotMatch(r.stdout+r.stderr,/Private|0123456789|٠١٢٣٤٥٦٧٨٩/)
  assert.equal(db.prepare('PRAGMA user_version').get().user_version,17)
})

test('raw SQL insert, update and replacement cannot bypass canonical uniqueness',t=>{
  const {db,saveSupplier}=setup(t)
  ok(saveSupplier(draft('0123456789')))
  ok(saveSupplier(draft(null)))
  const before=rows(db)
  for(const phone of ['0123456789','٠١٢٣٤٥٦٧٨٩','012 3456789','1234567\0suffix','00','']){
    assert.throws(()=>db.prepare("INSERT OR REPLACE INTO suppliers(name,phone) VALUES('X',?)").run(phone))
    assert.throws(()=>db.prepare('UPDATE OR REPLACE suppliers SET phone=? WHERE id=2').run(phone))
  }
  assert.deepEqual(rows(db),before)
  assert.ok(db.prepare("PRAGMA index_list('suppliers')").all().some(r=>r.name==='uq_suppliers_phone_present' && r.unique && r.partial))
})

test('two connections cannot claim equivalent phones and caller transactions stay intact',t=>{
  const {db,file,permissions,saveSupplier}=setup(t)
  const b=new DatabaseSync(file)
  try{
    b.exec('PRAGMA busy_timeout=0')
    const other=createSupplierRepository(b,permissions)
    let racing
    const first=createSupplierRepository(db,{requirePermission(key){
      if(db.isTransaction && !racing) racing=other.saveSupplier(draft('٠١٢٣٤٥٦٧٨٩'))
      return permissions.requirePermission(key)
    }})
    ok(first.saveSupplier(draft('0123456789')))
    fail(racing,'BUSY')
    fail(other.saveSupplier(draft('٠١٢٣٤٥٦٧٨٩')),'DUPLICATE_PHONE')
    assert.equal(rows(b).length,1)
    db.exec('BEGIN')
    fail(saveSupplier(draft(null)),'BUSY')
    assert.equal(db.isTransaction,true)
    db.exec('ROLLBACK')
  }finally{b.close()}
})

test('edition, session, database role and revocation checks prevent unauthorized writes',t=>{
  const {db,state,auth,saveSupplier,permissions}=setup(t)
  const standard=createSupplierRepository(db,createPermissionService(auth,createPolicy(true)))
  fail(standard.saveSupplier(draft(null)),'FORBIDDEN')
  state.status='locked'
  fail(saveSupplier(draft(null)),'FORBIDDEN')
  state.status='authenticated'
  state.user.role='cashier'
  fail(saveSupplier(draft(null)),'FORBIDDEN')
  state.user.role='manager'
  fail(saveSupplier(draft(null)),'FORBIDDEN')
  db.exec("UPDATE users SET role_id=(SELECT id FROM roles WHERE code='manager')")
  const guarded=createSupplierRepository(db,{requirePermission(key){
    if(rows(db).length) state.status='locked'
    return permissions.requirePermission(key)
  }})
  fail(guarded.saveSupplier(draft(null)),'FORBIDDEN')
  assert.deepEqual(rows(db),[])
  state.status='authenticated'
  ok(saveSupplier(draft(null)))
})

test('failure after insert rolls back and permits clean retry',t=>{
  const {db,saveSupplier}=setup(t)
  db.exec("CREATE TRIGGER stop AFTER INSERT ON suppliers BEGIN SELECT RAISE(ABORT,'private failure'); END")
  fail(saveSupplier(draft('0123456789')),'FAILED')
  assert.equal(db.isTransaction,false)
  assert.deepEqual(rows(db),[])
  db.exec('DROP TRIGGER stop')
  ok(saveSupplier(draft('0123456789')))
})
