import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { runMigrations } from '../src/main/database/migrate.ts'
import { createPolicy } from '../src/main/editionPolicy.ts'
import { createPermissionService } from '../src/main/services/permissionService.ts'
import { createAuthService } from '../src/main/services/authService.ts'
import { hashPassword } from '../src/main/services/passwordService.ts'
import { createSalesCartService } from '../src/main/services/salesCartService.ts'
import { createReturnsService } from '../src/main/services/returnsService.ts'

const password=randomUUID()
const hash=await hashPassword(password)
const key={saleId:1}
const cash=amountMinor=>({method:'cash',amountMinor})
function ok(r){assert.equal(r.ok,true,JSON.stringify(r));return r.data}
function fail(r,code='FORBIDDEN'){assert.deepEqual(r,{ok:false,code})}
function ledger(db){
  return ['sales','sale_items','stock_movements','payments','sale_balances','customer_balances']
    .map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY 1').all())
}
async function shop(t,edition='standard'){
  const db=new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys=ON')
  runMigrations(db)
  db.prepare(`INSERT INTO users(role_id,username,display_name,password_hash)
    SELECT id,code,code,? FROM roles WHERE code IN ('admin','manager','cashier')`).run(hash)
  db.exec(`INSERT INTO customers(name) VALUES('Private customer');
    INSERT INTO products(id,name_en) VALUES(1,'Ring');
    INSERT INTO product_variants(id,product_id,unit_id,sku,cost_minor,price_minor)
    SELECT 1,1,id,'RING',30,100 FROM units WHERE code='pcs';
    INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled)
    SELECT 1,id,'opening',2 FROM users WHERE username='admin'`)
  const auth=createAuthService(db)
  t.after(()=>{auth.dispose();db.close()})
  const policy=createPolicy(edition==='standard',edition)
  const permissions=createPermissionService(auth,policy)
  const service=createReturnsService(db,permissions)
  async function login(username){
    ok(await auth.logout())
    const result=await auth.login({username,password})
    ok(result)
    return result.state.user.id
  }
  await login('admin')
  const sales=createSalesCartService(db,permissions)
  ok(sales.postSale({customerId:1,lines:[{variantId:1,quantityScaled:2,expectedPriceMinor:100,discountMinor:0}],
    discountMinor:0,expectedTotalMinor:200,payments:[{method:'cash',tenderedMinor:200}]}))
  const expected=ok(service.getInvoice(key)).revision
  const request={...key,expected,selection:{mode:'full'}}
  const quote=ok(service.quoteReturn(request))
  const post={...request,reason:'Wrong size',expectedReturnMinor:quote.returnMinor,
    expectedRefundableMinor:quote.refundableMinor,refunds:[cash(50)]}
  return {db,auth,login,service,permissions,policy,request,post}
}

for(const edition of ['standard','pro']) test(edition+' real manager returns goods, admin settles pending refund',async t=>{
  const {db,login,service,post}=await shop(t,edition)
  assert.ok(Object.isFrozen(service))
  const manager=await login('manager')
  const result=ok(service.postReturn(post))
  assert.equal(result.balanceMinor,-150)
  const admin=await login('admin')
  const payout={...key,expected:result.revision,expectedRefundableMinor:150,
    refunds:[{method:'wallet',amountMinor:150,reference:'TX-PRIVATE'}]}
  assert.equal(ok(service.postRefund(payout)).balanceMinor,0)
  fail(service.postRefund(payout),'STALE_INVOICE')
  assert.equal(db.prepare("SELECT user_id FROM stock_movements WHERE movement_type='customer_return'").get().user_id,manager)
  assert.deepEqual(db.prepare("SELECT user_id FROM payments WHERE direction='refund' ORDER BY id").all().map(r=>r.user_id),[manager,admin])
  const page=ok(service.listHistory())
  assert.equal(page.items.length,3)
  assert.doesNotMatch(JSON.stringify([page,ok(service.getInvoice(key))]),/TX-PRIVATE|Private customer|password|cost/i)
})

test('all operations deny signed-out, cashier, locked and mandatory password change sessions',async t=>{
  const {db,login,service,auth,request,post}=await shop(t)
  const before=ledger(db)
  function denied(){
    fail(service.getInvoice({saleId:999}))
    fail(service.quoteReturn(request))
    fail(service.postReturn(post))
    fail(service.postRefund({}))
    fail(service.listHistory())
  }
  ok(await auth.lock())
  denied()
  ok(await auth.logout())
  denied()
  await login('cashier')
  denied()
  db.exec("UPDATE users SET must_change_password=1 WHERE username='manager'")
  await login('manager')
  denied()
  assert.deepEqual(ledger(db),before)
})

test('deny spoofed employee, permission flags, untrusted getters and arity before mutation',async t=>{
  const {service,post,db}=await shop(t)
  const before=ledger(db)
  let reads=0
  for(const extra of [{actorId:2},{employeeId:1},{role:'admin'},{userId:1},{allowRefund:true},
    {permissions:['sales.return']},{refunds:[{...cash(1),userId:1}]}]){
    fail(service.postReturn({...post,...extra}),extra.refunds?'INVALID_REFUND':'INVALID_INPUT')
  }
  fail(service.postReturn({...post,get refunds(){reads++;return []}}),'INVALID_INPUT')
  fail(service.postReturn(post,{actorId:2}),'INVALID_INPUT')
  fail(service.postReturn({...post,reason:'  '}),'INVALID_INPUT')
  fail(service.postReturn({...post,refunds:[cash(201)]}),'INVALID_REFUND')
  fail(service.postRefund({...key,expected:post.expected,expectedRefundableMinor:0,refunds:[cash(1)],actorId:2}),'INVALID_INPUT')
  assert.equal(reads,0)
  assert.deepEqual(ledger(db),before)
})

test('feature removal blocks reads and writes even with a valid administrator session',async t=>{
  const {auth,policy,db,post}=await shop(t)
  const before=ledger(db)
  for(const feature of ['salesReturns','invoices']){
    const access={...policy,info:{...policy.info,features:{...policy.info.features,[feature]:false}}}
    const guarded=createReturnsService(db,createPermissionService(auth,access))
    fail(guarded.getInvoice(key))
    fail(guarded.listHistory())
    fail(guarded.postReturn(post))
  }
  assert.deepEqual(ledger(db),before)
})

test('refund permission applies to both payout paths and is checked before commit',async t=>{
  const {db,post,permissions}=await shop(t)
  const before=ledger(db)
  let revoked=false
  const guarded=createReturnsService(db,{...permissions,requirePermission(k){
    if(k==='sales.refund' && (revoked || db.prepare("SELECT 1 FROM payments WHERE direction='refund'").get())){
      throw Error('permission withdrawn')
    }
    return permissions.requirePermission(k)
  }})
  fail(guarded.postReturn(post))
  assert.deepEqual(ledger(db),before)
  revoked=true
  fail(guarded.postReturn(post))
  const pending=ok(guarded.postReturn({...post,refunds:[]}))
  const prior=ledger(db)
  fail(guarded.postRefund({...key,expected:pending.revision,expectedRefundableMinor:200,refunds:[cash(25)]}))
  assert.deepEqual(ledger(db),prior)
  assert.equal(db.isTransaction,false)
})

test('replacement session with the same ID cannot complete a pending return',async t=>{
  const {db,permissions,post}=await shop(t)
  const before=ledger(db)
  const guarded=createReturnsService(db,{...permissions,requirePermission(k){
    const user=permissions.requirePermission(k)
    return db.isTransaction?{...user}:user
  }})
  fail(guarded.postReturn(post))
  assert.deepEqual(ledger(db),before)
})

test('a disabled employee loses an already logged-in session before return posting',async t=>{
  const {service,db,post,login}=await shop(t)
  await login('manager')
  const before=ledger(db)
  db.exec("UPDATE users SET is_active=0 WHERE username='manager'")
  fail(service.postReturn(post))
  assert.deepEqual(ledger(db),before)
})
