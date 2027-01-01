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
    const gate=new Int32Array(new SharedArrayBuffer(4))
    const jobs=Array.from({length:6},(_,i)=>new Promise((resolve,reject)=>{
      const w=new Worker(new URL(import.meta.url),{workerData:{file,i,gate}})
      w.on('message',resolve).on('error',reject)
    }))
    const results=await Promise.all(jobs)
    const ok=results.filter(x=>x.ok)
    assert.deepEqual(ok.map(x=>x.data.invoiceNo).sort(),['PUR-000001','PUR-000002','PUR-000003','PUR-000004'])
    assert.equal(results.filter(x=>x.code==='DUPLICATE_INVOICE').length,2)
    assert.equal(db.prepare('SELECT quantity_scaled n FROM inventory_balances').get().n,8)
    console.log('PASS six workers, four invoices, two duplicate rejections, eight units')
  }finally{db.close();rmSync(dir,{recursive:true,force:true,maxRetries:10})}
}else{
  const {file,i,gate}=workerData, db=new DatabaseSync(file)
  db.exec('PRAGMA busy_timeout=10000; PRAGMA foreign_keys=ON')
  const state={status:'authenticated',user:{role:'admin',id:1}}
  const repo=createPurchaseRepository(db,createPermissionService({getStateForAuthorization:()=>state},createPolicy(false,'pro')))
  const draft={supplierId:1,supplierInvoiceNo:i<3?'Same':'REF'+i,discountMinor:0,lines:[{variantId:1,quantity:'2',unitCostMinor:10,discountMinor:0}]}
  const expected=repo.quotePurchase(draft).data
  Atomics.add(gate,0,1); Atomics.notify(gate,0)
  for(let n=Atomics.load(gate,0);n<6;n=Atomics.load(gate,0))assert.notEqual(Atomics.wait(gate,0,n,15000),'timed-out')
  const result=repo.postPurchase({draft,expected,payments:[]})
  db.close()
  parentPort.postMessage(result)
}
