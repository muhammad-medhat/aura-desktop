import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { runMigrations } from '../src/main/database/migrate.ts'
import { createSupplierRepository } from '../src/main/database/supplierRepository.ts'
import { createPermissionService } from '../src/main/services/permissionService.ts'
import { createPolicy } from '../src/main/editionPolicy.ts'

function ok(r){assert.equal(r.ok,true,JSON.stringify(r));return r.data}
function fail(r,code='INVALID_INPUT'){assert.deepEqual(r,{ok:false,code})}
const ids=r=>ok(r).items.map(i=>i.id)
function shop(t){
  const db=new DatabaseSync(':memory:')
  t.after(()=>db.close())
  runMigrations(db)
  db.exec("INSERT INTO users(id,role_id,username,display_name,password_hash) SELECT 1,id,'admin','Owner','fixture' FROM roles WHERE code='admin'")
  const state={status:'authenticated',user:{id:1,role:'admin'},mustChangePassword:false}
  const auth={getStateForAuthorization:()=>state}
  const policy=createPolicy(false,'pro')
  const permissions=createPermissionService(auth,policy)
  const repo=createSupplierRepository(db,permissions)
  for(const [name,phone] of [['مَكْتَبــة النور','٠١٠ ۱۲۳۴-5678'],['Delta  Trade','0020 1098765432'],
    ['DELTA trade',null],['Delta %_','01234567891'],['نور Alex','01000005555']]){
    ok(repo.saveSupplier({mode:'create',values:{name,phone,address:'Private address',notes:'Confidential'}}))
  }
  db.exec('UPDATE suppliers SET is_active=0 WHERE id IN (4,5)')
  return {db,repo,state,auth,policy,permissions}
}

test('supplier profiles retain stored spellings, normalized phones and archived details',t=>{
  const {repo}=shop(t)
  const first=ok(repo.getSupplier(1))
  assert.equal(first.name,'مَكْتَبــة النور')
  assert.equal(first.phone,'01012345678')
  assert.equal(first.address,'Private address')
  assert.equal(first.notes,'Confidential')
  assert.equal(ok(repo.getSupplier(4)).active,false)
  fail(repo.getSupplier(99),'NOT_FOUND')
  for(const id of [0,-1,1.1,NaN,2**53,'1',null]) fail(repo.getSupplier(id))
  fail(repo.getSupplier(1,2))
})

test('Arabic vowel marks and tatweel, English case and repeated spaces normalize for search',t=>{
  const {repo}=shop(t)
  for(const search of ['مكتبة النور',' مَكْتَبَة   النور ','مكـتبة']) assert.deepEqual(ids(repo.listSuppliers({search})),[1])
  assert.deepEqual(ids(repo.listSuppliers({search:'deLTa  TRADE'})),[2,3])
  assert.deepEqual(ids(repo.listSuppliers({search:'نور alex'})),[5])
  assert.deepEqual(ids(repo.listSuppliers({search:'%_'})),[4])
  assert.deepEqual(ids(repo.listSuppliers({search:"' OR 1=1 --"})),[])
})

test('management searches phone fragments, local leading zero and international notation',t=>{
  const {repo}=shop(t)
  for(const search of ['+20-1098765432','٠٠٢٠ ١٠٩٨٧٦٥٤٣٢','۹۸۷۶۵۴','20 1098']){
    assert.deepEqual(ids(repo.listSuppliers({search})),[2])
  }
  assert.deepEqual(ids(repo.listSuppliers({search:'٠١٠-۱۲۳۴'})),[1])
  assert.deepEqual(ids(repo.listSuppliers({search:'5555',active:false})),[5])
})

test('status filters combine with search and cover both statuses by default',t=>{
  const {repo}=shop(t)
  assert.equal(ids(repo.listSuppliers()).length,5)
  assert.deepEqual(ids(repo.listSuppliers({active:false})),[4,5])
  assert.deepEqual(ids(repo.listSuppliers({active:true})),[2,3,1])
  assert.deepEqual(ids(repo.listSuppliers({search:'نور',active:true})),[1])
  assert.deepEqual(ids(repo.listSuppliers({search:'نور',active:false})),[5])
  assert.deepEqual(ok(repo.listSuppliers({offset:100})),{items:[],more:false})
})

test('stable tie breaking, default page size and lookahead across both projections',t=>{
  const {db,repo,permissions}=shop(t)
  for(let i=0;i<30;i++) db.exec("INSERT INTO suppliers(name) VALUES('Same')")
  const again=createSupplierRepository(db,permissions)
  for(const list of [repo.listSuppliers,again.lookupSuppliers]){
    const first=ok(list({search:'same'}))
    assert.equal(first.items.length,25)
    assert.equal(first.more,true)
    const last=ok(list({search:'same',offset:25,limit:5}))
    assert.equal(last.more,false)
    assert.deepEqual([...first.items,...last.items].map(i=>i.id),Array.from({length:30},(_,i)=>i+6))
  }
})

test('purchase lookup excludes archived profiles, private fields and hidden fragments',t=>{
  const {repo,db}=shop(t)
  const find=search=>ok(repo.lookupSuppliers({search})).items
  assert.deepEqual(find('Delta'),[{id:2,name:'Delta  Trade',phoneLast4:'5432'},{id:3,name:'DELTA trade',phoneLast4:null}])
  for(const q of ['٥٤٣٢','+20 1098765432','۰۰۲۰۱۰۹۸۷۶۵۴۳۲']) assert.deepEqual(find(q),[find('Delta')[0]])
  for(const q of ['9876','10987','+201098765','5555','01234567891','Alex']) assert.deepEqual(find(q),[])
  assert.deepEqual(find('مكتبة'),[{id:1,name:'مَكْتَبــة النور',phoneLast4:'5678'}])
  db.exec('UPDATE suppliers SET is_active=0 WHERE id=1')
  assert.deepEqual(find('مكتبة'),[])
})

test('reject malformed options without invoking caller code',t=>{
  const {repo}=shop(t)
  let calls=0
  for(const bad of [null,[],{unknown:true},{limit:0},{limit:101},{limit:1.2},{offset:-1},{offset:2**53},
    {active:1},{search:'x'.repeat(101)},{search:'\n'},{search:'ـَ'},{search:42},
    {get search(){calls++;return 'Delta'}},new Proxy({},{ownKeys(){calls++;return []}})]){
    fail(repo.listSuppliers(bad))
    fail(repo.lookupSuppliers(bad))
  }
  for(const bad of [{},{search:' '},{search:'Delta',active:true},{search:'Delta',active:false}]){
    fail(repo.lookupSuppliers(bad))
  }
  fail(repo.lookupSuppliers())
  fail(repo.lookupSuppliers({search:'Delta'},true))
  fail(repo.listSuppliers({},true))
  assert.equal(calls,0)
})

test('management and purchase permissions are independently enforced in Pro',t=>{
  const {db,auth,policy}=shop(t)
  for(const feature of ['suppliers','purchases']){
    const access={...policy,info:{...policy.info,features:{...policy.info.features,[feature]:false}}}
    const repo=createSupplierRepository(db,createPermissionService(auth,access))
    fail(repo.lookupSuppliers({search:'Delta'}),'FORBIDDEN')
    if(feature==='purchases') ok(repo.getSupplier(1))
    else fail(repo.listSuppliers(),'FORBIDDEN')
  }
})

test('Standard, cashier, locked, expired and invalid database accounts cannot read',t=>{
  const {db,state,auth,repo}=shop(t)
  function denied(r){
    fail(r.getSupplier(999),'FORBIDDEN')
    fail(r.listSuppliers(),'FORBIDDEN')
    fail(r.lookupSuppliers({search:'نور'}),'FORBIDDEN')
  }
  denied(createSupplierRepository(db,createPermissionService(auth,createPolicy(true))))
  state.status='locked'; denied(repo)
  state.status='signedOut'; denied(repo)
  state.status='authenticated'; state.mustChangePassword=true; denied(repo)
  state.mustChangePassword=false; state.user.role='cashier'; denied(repo)
  state.user.role='manager'
  db.exec("UPDATE users SET role_id=(SELECT id FROM roles WHERE code='manager')")
  ok(repo.lookupSuppliers({search:'Delta'}))
  db.exec('UPDATE users SET is_active=0')
  denied(repo)
})

test('replacement session suppresses results and caller transaction remains intact',t=>{
  const {db,permissions,repo}=shop(t)
  let checks=0
  const guarded=createSupplierRepository(db,{requirePermission(key){
    const actor=permissions.requirePermission(key)
    return key==='purchases.manage' && ++checks===2?{...actor}:actor
  }})
  fail(guarded.lookupSuppliers({search:'نور'}),'FORBIDDEN')
  db.exec('BEGIN')
  fail(repo.listSuppliers(),'BUSY')
  assert.equal(db.isTransaction,true)
  db.exec('ROLLBACK')
})
