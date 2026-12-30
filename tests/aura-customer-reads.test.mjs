import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { runMigrations } from '../src/main/database/migrate.ts'
import { createCustomerRepository } from '../src/main/database/customerRepository.ts'
import { createCustomerReadService } from '../src/main/services/customerReadService.ts'
import { createPermissionService } from '../src/main/services/permissionService.ts'
import { createPolicy } from '../src/main/editionPolicy.ts'

function ok(result) {
  assert.equal(result.ok,true,JSON.stringify(result))
  return result.data
}
function setup(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => { if (db.isOpen) db.close() })
  runMigrations(db)
  db.exec(`INSERT INTO customers(name,phone,address,notes,is_active) VALUES
    ('مُحَمَّـد  علي','01234567890','Secret address','Private',1),
    ('Alex %_ Shop','+201234567891',NULL,'Private',1),
    ('Alex %_ Shop','01234567892',NULL,NULL,0),
    ('ALEx %_ shop',NULL,NULL,NULL,1)`)
  const repo = createCustomerRepository(db)
  const ids = filter => ok(repo.listCustomers(filter)).items.map(c=>c.id)
  return {db,repo,ids}
}

test('Arabic marks, tatweel, English case and literal punctuation',t=>{
  const {ids} = setup(t)
  for (const search of ['محمد','مُحَـمَّد','  محمد علي ']) assert.deepEqual(ids({search}),[1])
  for (const search of ['aLeX','%_','shop']) assert.deepEqual(ids({search}),[2,3,4])
  for (const search of ["' OR 1=1 --",'Private','Secret address']) assert.deepEqual(ids({search}),[])
})

test('partial and international phone search with three digit sets',t=>{
  const {ids} = setup(t)
  for (const search of ['٠١٢ ٣٤٥٦-٧٨٩٠','۶۷۸۹۰','678-90']) assert.deepEqual(ids({search}),[1])
  for (const search of ['+20 1234567891','٠٠٢٠-١٢٣٤٥٦٧٨٩١']) assert.deepEqual(ids({search}),[2])
  assert.deepEqual(ids({search:'789',active:false}),[3])
  assert.deepEqual(ids({search:'789',active:true}),[2,1])
})

test('detail includes archived rows and distinguishes missing from invalid IDs',t=>{
  const {repo,ids} = setup(t)
  assert.deepEqual(ids(),[2,3,4,1])
  assert.deepEqual(ids({active:false}),[3])
  assert.equal(ok(repo.getCustomer(3)).active,false)
  const item=ok(repo.getCustomer(1))
  assert.equal(item.address,'Secret address')
  assert.equal(item.notes,'Private')
  assert.deepEqual(item,ok(repo.listCustomers({search:'محمد'})).items[0])
  assert.equal(repo.getCustomer(99).code,'NOT_FOUND')
  for(const id of [0,-1,1.5,2**53,'1',null]) assert.equal(repo.getCustomer(id).code,'INVALID_INPUT')
})

test('stable ties and page boundaries for both projections',t=>{
  const {repo,db} = setup(t)
  const insert=db.prepare("INSERT INTO customers(name) VALUES('Zed')")
  for(let i=0;i<101;i++) insert.run()
  for(const query of [repo.listCustomers,repo.lookupCustomers]) {
    const first=ok(query({search:'zed'}))
    assert.equal(first.items.length,25)
    assert.equal(first.more,true)
    const large=ok(query({search:'zed',limit:100}))
    assert.equal(large.items.length,100)
    assert.equal(large.more,true)
    const last=ok(query({search:'zed',offset:100}))
    assert.equal(last.more,false)
    assert.deepEqual([...large.items,...last.items].map(r=>r.id),Array.from({length:101},(_,i)=>i+5))
    assert.deepEqual(ok(query({search:'zed',offset:101})),{items:[],more:false})
  }
})

test('checkout excludes archives, private fields and hidden phone fragments',t=>{
  const {repo} = setup(t)
  const lookup=search=>ok(repo.lookupCustomers({search})).items
  assert.deepEqual(lookup('alex'),[
    {id:2,name:'Alex %_ Shop',phoneLast4:'7891'},
    {id:4,name:'ALEx %_ shop',phoneLast4:null}
  ])
  assert.deepEqual(lookup('٠٠٢٠ ١٢٣٤٥٦٧٨٩١'),lookup('7891'))
  assert.equal(lookup('7891').length,1)
  for (const search of ['7892','01234567892','01234','2345','Private']) assert.deepEqual(lookup(search),[])
})

test('reject unsafe filters without invoking getters',t=>{
  const {repo} = setup(t)
  let accessed=false
  for(const invalid of [null,[],{limit:0},{limit:101},{offset:-1},{offset:1.5},{search:'x'.repeat(151)},
    {search:'a\0b'},{active:1},{role:'admin'},{get search(){accessed=true}}, new Proxy({}, {})]) {
    assert.equal(repo.listCustomers(invalid).code,'INVALID_INPUT')
  }
  assert.equal(accessed,false)
  for(const input of [undefined,{}, {search:' '},{search:'ـ'},{search:'\u200b'},{search:'a',active:true}]) {
    assert.equal(repo.lookupCustomers(input).code,'INVALID_INPUT')
  }
})

for(const edition of ['standard','pro']) test(edition+' live role, session and feature enforcement',t=>{
  const {db}=setup(t)
  const policy=createPolicy(edition==='standard',edition)
  const features={...policy.info.features}
  const user={id:1,role:'cashier'}
  let state={status:'authenticated',user,mustChangePassword:false}
  const permissions=createPermissionService({getStateForAuthorization:()=>state},{...policy,info:{...policy.info,features}})
  const s=createCustomerReadService(db,permissions)
  const lookup=()=>s.lookupCustomers({search:'Alex'})
  assert.equal(ok(lookup()).items.length,2)
  assert.equal(s.listCustomers().code,'FORBIDDEN')
  assert.equal(s.getCustomer(1).code,'FORBIDDEN')
  assert.equal(s.lookupCustomers({search:'Alex'},true).code,'INVALID_INPUT')
  for(const key of ['sales','customers']) {
    features[key]=false
    assert.equal(lookup().code,'FORBIDDEN')
    features[key]=true
  }
  for(const role of ['manager','admin']) {
    state={...state,user:{id:2,role}}
    assert.equal(ok(s.listCustomers()).items.length,4)
    assert.equal(ok(s.getCustomer(3)).active,false)
  }
  state={...state,mustChangePassword:true}
  assert.equal(lookup().code,'FORBIDDEN')
  for(const status of ['locked','signedOut']) {
    state={status}
    assert.equal(s.listCustomers().code,'FORBIDDEN')
    assert.equal(lookup().code,'FORBIDDEN')
  }
})

test('session replacement suppresses pending data and database errors stay private',t=>{
  const {db,repo}=setup(t)
  const actor={id:1,role:'admin'}
  let checks=0
  const s=createCustomerReadService(db,{requirePermission(){return ++checks<=3 ? actor : {...actor}}})
  assert.deepEqual(s.lookupCustomers({search:'Alex'}),{ok:false,code:'FORBIDDEN'})
  db.exec('BEGIN')
  ok(repo.listCustomers())
  assert.ok(db.isTransaction)
  db.exec('ROLLBACK')
  db.close()
  assert.deepEqual(repo.getCustomer(1),{ok:false,code:'FAILED'})
})
