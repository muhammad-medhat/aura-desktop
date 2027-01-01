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
import { createSessionManager } from '../src/main/services/sessionManager.ts'
import { createAuthRepository } from '../src/main/database/authRepository.ts'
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
function rejected(repo,input,code){
  const before=snapshot(repo.db)
  fail(repo.postPurchase(input),code)
  assert.equal(repo.db.isTransaction,false)
  assert.deepEqual(snapshot(repo.db),before)
  assert.deepEqual(repo.db.prepare('PRAGMA foreign_key_check').all(),[])
}
const part=(amountMinor,method='cash',reference=null)=>({method,amountMinor,reference})
const post=(r,payments=[])=>ok(r.postPurchase({...request(r),payments}))
const pay=(p,...payments)=>({purchaseId:p.purchaseId,expectedBalanceMinor:p.balanceMinor,payments})
function denyAll(api,input){
  const {draft}=input
  const source={mode:'sku',sku:'R'}
  const calls={
    resolveVariant:[source],addPurchaseItem:[{draft:{...draft,lines:[]},source,quantity:'1'}],
    validateDraft:[draft],quotePurchase:[draft],postPurchase:[input],
    payPurchase:[{purchaseId:1,expectedBalanceMinor:528,payments:[part(10)]}],
    getPurchase:[{purchaseId:1}],listPurchases:[],listPurchasePayments:[{purchaseId:1}]
  }
  assert.deepEqual(Object.keys(api).sort(),Object.keys(calls).sort())
  for(const [method,args] of Object.entries(calls)) fail(api[method](...args),'FORBIDDEN')
}

test('real logins attribute invoice, movements and each payment to the actual employee',async t=>{
  const r=shop(t),password=randomUUID()
  r.db.prepare('UPDATE users SET password_hash=?').run(await hashPassword(password))
  const auth=createAuthService(r.db)
  const api=createPurchaseService(r.db,createPermissionService(auth,createPolicy(false,'pro')))
  async function login(username){
    await auth.logout()
    assert.equal((await auth.login({username,password})).ok,true)
  }
  try{
    denyAll(api,request(r))
    await login('manager')
    const input=request(api,r.draft)
    const p=ok(api.postPurchase({...input,payments:[part(100)]}))
    assert.deepEqual(r.db.prepare('SELECT user_id FROM stock_movements ORDER BY id').all().map(x=>x.user_id),[2,2])
    assert.equal(ok(api.getPurchase({purchaseId:p.purchaseId})).employeeId,2)
    auth.systemLock()
    denyAll(api,input)
    await login('cashier')
    denyAll(api,input)
    await login('owner')
    const settled=ok(api.payPurchase(pay(p,part(300,'card','Terminal-1'),part(128,'transfer'))))
    assert.equal(settled.balanceMinor,0)
    assert.deepEqual(ok(api.listPurchasePayments({purchaseId:p.purchaseId})).items.map(x=>x.employeeId),[1,1,2])
    assert.equal(ok(api.listPurchases()).items[0].employeeId,2)
    assert.deepEqual(r.db.prepare('PRAGMA foreign_key_check').all(),[])
  }finally{auth.dispose()}
})
test('Pro preview supports scan, negotiated costs, validation, quote and posting',t=>{
  const r=shop(t),source={mode:'barcode',barcode:'0012'}
  assert.ok(Object.isFrozen(r.api))
  const item=ok(r.resolveVariant(source))
  assert.equal(item.suggestedCostMinor,80)
  const draft=ok(r.addPurchaseItem({draft:{...r.draft,lines:[],discountMinor:0},source,quantity:'٢'}))
  draft.lines[0].unitCostMinor=90
  assert.equal(ok(r.validateDraft(draft)).lines[0].quantityScaled,2)
  const input=request(r,draft)
  assert.equal(input.expected.totalMinor,180)
  const p=ok(r.postPurchase(input))
  rejected(r,input,'DUPLICATE_INVOICE')
  assert.equal(ok(r.getPurchase({invoiceNo:p.invoiceNo})).lines[0].unitCostMinor,90)
})
test('Standard, packaged preview and each missing grant deny all nine calls',t=>{
  const r=shop(t),input=request(r)
  post(r)
  const before=snapshot(r.db)
  for(const policy of [createPolicy(false,'standard'),createPolicy(true,'pro')]){
    denyAll(createPurchaseService(r.db,createPermissionService(r.auth,policy)),input)
  }
  for(const denied of ['products.cost','suppliers.manage','suppliers.balances','purchases.manage']){
    const api=createPurchaseService(r.db,{requirePermission(key){
      if(key===denied)throw Error('internal denial')
      return r.perms.requirePermission(key)
    }})
    denyAll(api,input)
  }
  assert.deepEqual(snapshot(r.db),before)
})
test('idle lock, mandatory password change, role drift and account deactivation revoke access',t=>{
  const r=shop(t),input=request(r)
  let now=0
  const accounts=createAuthRepository(r.db),sessions=createSessionManager(accounts,()=>now)
  const api=createPurchaseService(r.db,createPermissionService({getStateForAuthorization:sessions.getState},createPolicy(false,'pro')))
  function signIn(){assert.ok(sessions.acceptVerified(sessions.beginAttempt(),accounts.findActiveById(1)))}
  try{
    signIn()
    now+=31*60_000
    denyAll(api,input)
    signIn()
    ok(api.quotePurchase(r.draft))
    r.db.exec('UPDATE users SET must_change_password=1 WHERE id=1')
    denyAll(api,input)
    signIn()
    denyAll(api,input)
    r.db.exec("UPDATE users SET must_change_password=0,role_id=(SELECT id FROM roles WHERE code='manager') WHERE id=1")
    denyAll(api,input)
    signIn()
    ok(api.listPurchases())
    r.db.exec('UPDATE users SET is_active=0 WHERE id=1')
    denyAll(api,input)
  }finally{sessions.dispose()}
})
test('exact arity, forged actor, totals, and accessors never authorize changes',t=>{
  const r=shop(t),input=request(r)
  let called=false
  for(const method of Object.keys(r.api)) fail(r.api[method](input,{employeeId:2}))
  for(const extra of [{actorId:2},{userId:2},{role:'admin'},{invoiceNo:'MANUAL'},{paidMinor:528}]){
    rejected(r,{...input,...extra},'INVALID_INPUT')
  }
  rejected(r,{...input,get draft(){called=true;return r.draft}},'INVALID_INPUT')
  rejected(r,{...input,expected:{...input.expected,totalMinor:1}},'STALE_RECORD')
  rejected(r,{...input,payments:[{...part(1),employeeId:2}]},'INVALID_PAYMENT')
  assert.equal(called,false)
  const p=post(r)
  fail(r.payPurchase({...pay(p,part(1)),employeeId:2}))
  fail(r.payPurchase(pay(p,{...part(1),userId:2})),'INVALID_PAYMENT')
  assert.equal(ok(r.listPurchasePayments({purchaseId:1})).items.length,0)
})
test('changed login between service entry and repository authorization cannot inherit a call',t=>{
  const r=shop(t),input=request(r)
  let n=0
  const api=createPurchaseService(r.db,{requirePermission(key){
    if(++n===2)r.state.user={...r.state.user}
    return r.perms.requirePermission(key)
  }})
  fail(api.postPurchase(input),'FORBIDDEN')
  assert.equal(r.db.prepare('SELECT count(*) n FROM purchases').get().n,0)
  ok(api.postPurchase(input))
})
test('same employee logging in again during posting rolls back stock, invoice, counter and payment',t=>{
  const r=shop(t),input={...request(r),payments:[part(100)]}
  r.db.function('switch_login',()=>{r.state.user={...r.state.user};return 1})
  r.db.exec('CREATE TEMP TRIGGER switch_login AFTER INSERT ON supplier_payments BEGIN SELECT switch_login(); END')
  rejected(r,input,'FORBIDDEN')
  r.db.exec('DROP TRIGGER switch_login')
  assert.equal(ok(r.postPurchase(input)).invoiceNo,'PUR-000001')
})
test('loss of financial grant during later settlement rolls back both payment entries',t=>{
  const r=shop(t),p=post(r),before=snapshot(r.db)
  let allowed=true
  const api=createPurchaseService(r.db,{requirePermission(key){
    if(!allowed&&key==='suppliers.balances')throw Error('access changed')
    return r.perms.requirePermission(key)
  }})
  r.db.function('revoke',()=>{allowed=false;return 1})
  r.db.exec("CREATE TEMP TRIGGER revoke AFTER INSERT ON supplier_payments WHEN NEW.method='wallet' BEGIN SELECT revoke(); END")
  fail(api.payPurchase(pay(p,part(128),part(400,'wallet'))),'FORBIDDEN')
  assert.deepEqual(snapshot(r.db),before)
  assert.equal(r.db.isTransaction,false)
  fail(api.getPurchase({purchaseId:1}),'FORBIDDEN')
})
test('financial results withheld when session changes after the SQLite read',t=>{
  const r=shop(t)
  post(r,[part(10)])
  for(const method of ['getPurchase','listPurchases','listPurchasePayments']){
    let count=0
    const api=createPurchaseService(r.db,{requirePermission(key){
      if(key==='products.cost'&&++count===2)r.state.user={...r.state.user}
      return r.perms.requirePermission(key)
    }})
    fail(method==='listPurchases'?api[method]():api[method]({purchaseId:1}),'FORBIDDEN')
    assert.equal(count,2)
  }
})
test('payment business errors, stale balances and SQLite failures leave the ledger intact',t=>{
  const r=shop(t),p=post(r,[part(100)])
  const input=pay(p,part(200))
  ok(r.payPurchase(input))
  const before=snapshot(r.db)
  fail(r.payPurchase(input),'STALE_RECORD')
  fail(r.payPurchase({...input,expectedBalanceMinor:228,payments:[part(229)]}),'INVALID_PAYMENT')
  r.db.exec("CREATE TEMP TRIGGER fault AFTER INSERT ON supplier_payments BEGIN SELECT RAISE(FAIL,'sensitive database error'); END")
  fail(r.payPurchase({...input,expectedBalanceMinor:228}),'FAILED')
  assert.deepEqual(snapshot(r.db),before)
  r.db.exec('BEGIN')
  fail(r.listPurchases(),'BUSY')
  assert.ok(r.db.isTransaction)
  r.db.exec('ROLLBACK')
})
