import { Worker, workerData, parentPort, isMainThread } from 'node:worker_threads'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { mkdtempSync,rmSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { createPurchaseRepository } from '../src/main/database/purchaseRepository.ts'
import { createPermissionService } from '../src/main/services/permissionService.ts'
import { createPolicy } from '../src/main/editionPolicy.ts'
import { runMigrations } from '../src/main/database/migrate.ts'
if(isMainThread){
  const dir=mkdtempSync(join(tmpdir(),'purchase-')),file=join(dir,'race.db')
  const db=new DatabaseSync(file)
  try {
    db.exec('PRAGMA journal_mode=WAL')
    runMigrations(db)
    db.exec(`INSERT INTO users(id,role_id,username,display_name,password_hash) SELECT 1,id,'owner','Owner','test' FROM roles WHERE code='admin';
      INSERT INTO suppliers(name) VALUES('S'); INSERT INTO products(name_en) VALUES('R');
      INSERT INTO product_variants(product_id,unit_id,sku,cost_minor,price_minor) SELECT 1,id,'R',10,20 FROM units WHERE code='pcs'`)
    const repo=service(db)
    const draft={supplierId:1,supplierInvoiceNo:'S1',discountMinor:0,
      lines:[{variantId:1,quantity:'2',unitCostMinor:10,discountMinor:0}]}
    const expected=repo.quotePurchase(draft).data
    const posted=repo.postPurchase({draft,expected,payments:[]})
    assert.equal(posted.data.balanceMinor,20)
    const gate=new Int32Array(new SharedArrayBuffer(4))
    const jobs=Array.from({length:6},(_,i)=>new Promise((resolve,reject)=>{
      const w=new Worker(new URL(import.meta.url),{workerData:{file,i,gate}})
      w.on('message',resolve).on('error',reject)
    }))
    const results=await Promise.all(jobs)
    assert.equal(results.filter(x=>x.ok).length,1)
    assert.equal(results.filter(x=>x.code==='STALE_RECORD').length,5)
    assert.equal(db.prepare('SELECT count(*) n FROM supplier_payments').get().n,2)
    assert.equal(db.prepare('SELECT balance_minor n FROM purchase_balances').get().n,0)
    assert.equal(db.prepare('SELECT quantity_scaled n FROM inventory_balances').get().n,2)
    assert.equal(db.prepare('SELECT count(*) n FROM stock_movements').get().n,1)
    console.log('PASS six workers, one split settlement, five stale rejections, unchanged stock')
  }finally{db.close();rmSync(dir,{recursive:true,force:true,maxRetries:10})}
}else{
  const {file,i,gate}=workerData, db=new DatabaseSync(file)
  db.exec('PRAGMA busy_timeout=10000; PRAGMA foreign_keys=ON')
  const repo=service(db)
  const expectedBalanceMinor=db.prepare('SELECT balance_minor FROM purchase_balances WHERE purchase_id=1').get().balance_minor
  assert.equal(expectedBalanceMinor,20)
  Atomics.add(gate,0,1); Atomics.notify(gate,0)
  for(let n=Atomics.load(gate,0);n<6;n=Atomics.load(gate,0))assert.notEqual(Atomics.wait(gate,0,n,15000),'timed-out')
  const result=repo.payPurchase({purchaseId:1,expectedBalanceMinor,payments:[
    {method:'cash',amountMinor:5,reference:null},
    {method:'wallet',amountMinor:15,reference:'transaction-'+i}
  ]})
  db.close()
  parentPort.postMessage(result)
}

function service(db){
  const state={status:'authenticated',user:{role:'admin',id:1}}
  return createPurchaseRepository(db,createPermissionService({getStateForAuthorization:()=>state},createPolicy(false,'pro')))
}
