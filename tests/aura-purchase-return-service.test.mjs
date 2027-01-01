import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { runMigrations } from '../src/main/database/migrate.ts'
import { createPolicy } from '../src/main/editionPolicy.ts'
import { createPermissionService } from '../src/main/services/permissionService.ts'
import { randomUUID } from 'node:crypto'
import { createPurchaseService } from '../src/main/services/purchaseService.ts'
import { createAuthService } from '../src/main/services/authService.ts'
import { hashPassword } from '../src/main/services/passwordService.ts'
function shop(t,file=":memory:"){
  const db=new DatabaseSync(file)
  t.after(()=>db.close())
  db.exec('PRAGMA foreign_keys=ON')
  runMigrations(db)
  db.exec(`INSERT INTO users(id,role_id,username,display_name,password_hash)
    SELECT 1,id,'owner','Owner','test' FROM roles WHERE code='admin';
    INSERT INTO suppliers(name,phone) VALUES('نور','01012345678'),('Delta',NULL);
    INSERT INTO products(name_en) VALUES('Ring'),('Ribbon');
    INSERT INTO product_variants(product_id,unit_id,sku,barcode,cost_minor,price_minor)
      SELECT 1,id,'R','0012',80,200 FROM units WHERE code='pcs';
    INSERT INTO product_variants(product_id,unit_id,sku,name_en,cost_minor,price_minor)
      SELECT 2,id,'B','Blue',300,500 FROM units WHERE code='m';`)
  const state={status:'authenticated',user:{id:1,role:'admin'}}
  const auth={getStateForAuthorization:()=>state}
  const perms=createPermissionService(auth,createPolicy(false,'pro'))
  const draft={supplierId:1,supplierInvoiceNo:'A1',discountMinor:30,lines:[
    {variantId:1,quantity:'2',unitCostMinor:100,discountMinor:20},
    {variantId:2,quantity:'١٫٢٥',unitCostMinor:302,discountMinor:0}]}
  db.exec(`INSERT INTO categories(name_ar) VALUES('أقمشة');
    UPDATE products SET name_ar='شريط',category_id=1 WHERE id=2;
    INSERT INTO product_variants(product_id,unit_id,sku,barcode,name_ar,cost_minor,price_minor)
      SELECT 2,id,'0012','X-03','أحمر',250,420 FROM units WHERE code='m'`)
  db.exec(`INSERT INTO users(id,role_id,username,display_name,password_hash)
    SELECT 2,id,'manager','Manager','test' FROM roles WHERE code='manager';
    INSERT INTO users(id,role_id,username,display_name,password_hash)
    SELECT 3,id,'cashier','Cashier','test' FROM roles WHERE code='cashier'`)
  const api=createPurchaseService(db,perms)
  return {db,auth,perms,state,draft,api,...api}
}
function ok(result){assert.equal(result.ok,true,JSON.stringify(result));return result.data}
function fail(result,code='INVALID_INPUT'){assert.deepEqual(result,{ok:false,code})}

function request(repo,draft=repo.draft) {
  return {draft,expected:ok(repo.quotePurchase(draft)),payments:[]}
}
function snapshot(db){
  return ['purchases','purchase_items','stock_movements','supplier_payments','settings','inventory_balances']
    .map(table=>db.prepare('SELECT * FROM '+table+' ORDER BY 1').all())
}
const part=(amountMinor,method='cash',reference=null)=>({method,amountMinor,reference})
const post=(r,payments=[])=>ok(r.postPurchase({...request(r),payments}))
import {createPurchaseReturnService} from '../src/main/services/purchaseReturnService.ts'
const full={purchaseId:1,selection:{mode:'full'}}
const partial=quantity=>({purchaseId:1,selection:{mode:'partial',lines:[{itemId:2,quantity}]}})
const receive={purchaseId:1,expectedPendingMinor:200,refunds:[part(200,'wallet','W1')]}
function setup(t){
  const r=shop(t)
  post(r,[part(300)])
  const api=createPurchaseReturnService(r.db,r.perms)
  const input={...full,expected:ok(api.quote(full)),reason:'لون مختلف',refunds:[part(100)]}
  return {...r,api,input}
}
function denied(api,input){
  const calls={lookup:[{purchaseId:1}],search:[{search:'A1'}],quote:[full],post:[input],
    receive:[receive],history:[],detail:[{kind:'return',id:3}]}
  for(const [name,args] of Object.entries(calls)) fail(api[name](...args),'FORBIDDEN')
}
function restricted(r,deny){
  return createPurchaseReturnService(r.db,{requirePermission(key){
    if(deny(key))throw Error('private permission detail')
    return r.perms.requirePermission(key)
  }})
}
test('real manager return and administrator collection record their own identities across locks and logout',async t=>{
  const r=setup(t),password=randomUUID()
  r.db.prepare('UPDATE users SET password_hash=?').run(await hashPassword(password))
  const auth=createAuthService(r.db)
  const api=createPurchaseReturnService(r.db,createPermissionService(auth,createPolicy(false,'pro')))
  async function login(username){
    await auth.logout()
    assert.ok((await auth.login({username,password})).ok)
  }
  try{
    assert.ok(Object.isFrozen(api))
    denied(api,r.input)
    await login('cashier')
    denied(api,r.input)
    await login('manager')
    assert.equal(ok(api.search({search:'A1'})).items.length,1)
    const receipt=ok(api.post({...r.input,expected:ok(api.quote(full))}))
    assert.equal(receipt.pendingMinor,200)
    assert.equal(ok(api.detail({kind:'return',id:receipt.returnItemIds[0]})).employeeId,2)
    auth.systemLock()
    denied(api,r.input)
    await login('owner')
    assert.equal(ok(api.receive(receive)).pendingMinor,0)
    assert.deepEqual(ok(api.history({kind:'refund'})).items.map(x=>x.employeeId),[1,2])
    assert.equal(ok(api.lookup({purchaseId:1})).pendingRefundMinor,0)
    await auth.logout()
    denied(api,r.input)
  }finally{auth.dispose()}
})
test('Standard and packaged Standard with Pro preview deny financial data and writes',t=>{
  const r=setup(t),before=snapshot(r.db)
  for(const policy of [createPolicy(false,'standard'),createPolicy(true,'pro')])
    denied(createPurchaseReturnService(r.db,createPermissionService(r.auth,policy)),r.input)
  assert.deepEqual(snapshot(r.db),before)
})
test('all seven operations require purchase, return, supplier, balance and cost grants',t=>{
  const r=setup(t)
  for(const key of ['purchases.manage','purchases.return','suppliers.manage','suppliers.balances','products.cost'])
    denied(restricted(r,k=>k===key),r.input)
})
test('independent refund denial protects both paths but allows a pending return',t=>{
  const r=setup(t),api=restricted(r,k=>k==='purchases.refund'),before=snapshot(r.db)
  fail(api.post(r.input),'FORBIDDEN')
  assert.deepEqual(snapshot(r.db),before)
  assert.equal(ok(api.post({...r.input,refunds:[]})).pendingMinor,300)
  fail(api.receive({...receive,expectedPendingMinor:300}),'FORBIDDEN')
  assert.equal(ok(api.history({kind:'refund'})).items.length,0)
})
test('Arabic and English quantities use the original precision and posting revalidates the quote',t=>{
  const {api}=setup(t)
  const q=ok(api.quote(partial('٠٫٦٢٥')))
  assert.deepEqual(q,ok(api.quote(partial('0.625'))))
  assert.equal(q.lines[0].quantityScaled,625)
  for(const n of ['0.0001','0','-1','1.251','1e0'])fail(api.quote(partial(n)),'INVALID_QUANTITY')
  const input={...partial('٠٫٦٢٥'),expected:q,reason:'Wrong size',refunds:[]}
  ok(api.post(input))
  fail(api.post(input),'STALE_RECORD')
})
test('forged identity, hidden accessors and unauthorized extra arguments fail without side effects',t=>{
  const {api,db,input}=setup(t),before=snapshot(db)
  let touched=false
  for(const extra of [{employeeId:2},{userId:2},{role:'admin'},{edition:'pro'}])fail(api.post({...input,...extra}))
  fail(api.post({...input,refunds:[{...part(1),employeeId:2}]}),'INVALID_PAYMENT')
  fail(api.post({...input,get reason(){touched=true;return 'fake'}}))
  fail(api.receive({...receive,userId:1}))
  fail(api.history({},1))
  fail(api.post(input,1))
  assert.equal(touched,false)
  assert.deepEqual(snapshot(db),before)
})
test('inactive, demoted and password-change accounts lose access despite cached state',t=>{
  const r=setup(t)
  for(const update of ['is_active=0','is_active=1,must_change_password=1',"must_change_password=0,role_id=(SELECT id FROM roles WHERE code='manager')"]){
    r.db.exec('UPDATE users SET '+update+' WHERE id=1')
    denied(r.api,r.input)
  }
})
for(const method of ['post','receive'])test('refund permission lost before commit rolls back '+method,t=>{
  const r=setup(t)
  if(method==='receive')ok(r.api.post(r.input))
  const before=snapshot(r.db)
  let revoked=false
  const api=restricted(r,k=>revoked && k==='purchases.refund')
  r.db.function('revoke_refund',()=>{revoked=true;return 1})
  r.db.exec('CREATE TEMP TRIGGER revoke AFTER INSERT ON supplier_payments BEGIN SELECT revoke_refund(); END')
  fail(api[method](method==='post'?r.input:receive),'FORBIDDEN')
  assert.equal(revoked,true)
  assert.deepEqual(snapshot(r.db),before)
  assert.equal(r.db.isTransaction,false)
})
test('same employee with a fresh login cannot inherit an in-flight write',t=>{
  const r=setup(t),before=snapshot(r.db)
  r.db.function('relogin',()=>{r.state.user={...r.state.user};return 1})
  r.db.exec('CREATE TEMP TRIGGER switch_session AFTER INSERT ON purchase_items BEGIN SELECT relogin(); END')
  fail(r.api.post(r.input),'FORBIDDEN')
  assert.deepEqual(snapshot(r.db),before)
})
test('another login cannot inherit the service entry grant',t=>{
  const r=setup(t)
  let first=true
  const changed=restricted(r,()=>{
    if(!first)r.state.user={...r.state.user}
    first=false
    return false
  })
  fail(changed.history(),'FORBIDDEN')
})
test('login replacement after the read snapshot withholds financial results',t=>{
  const r=setup(t)
  ok(r.api.post(r.input))
  let checks=0
  const guarded=restricted(r,key=>{
    if(key==='purchases.manage' && ++checks===2){
      assert.equal(r.db.isTransaction,false)
      r.state.user={...r.state.user}
    }
    return false
  })
  fail(guarded.history(),'FORBIDDEN')
  assert.equal(checks,2)
})
