import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, mkdirSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { migrations, CURRENT_SCHEMA_VERSION } from '../scripts/aura-validation-migrations.mjs'
import { createBackupPaths } from '../src/main/backup/backupPaths.ts'
import { createBackupService } from '../src/main/backup/backupService.ts'
import { createBackupValidator } from '../src/main/backup/backupValidation.ts'
import { createBackupRestoreService } from '../src/main/backup/backupRestore.ts'
import { runProtectedUpgrade } from '../src/main/backup/preUpgrade.ts'

function seed(db, version) {
  db.exec('PRAGMA foreign_keys=ON; PRAGMA trusted_schema=OFF')
  for (const m of migrations.slice(0,version)) {
    db.exec(m.sql)
    db.exec('PRAGMA user_version=' + m.version)
  }
  db.exec(`
    INSERT INTO users(role_id,username,display_name,password_hash)
      SELECT id,'owner','Test Owner','fixture' FROM roles WHERE code='admin';
    INSERT INTO settings VALUES ('setup.admin_created','1');
    INSERT INTO products(name_ar) VALUES ('سوار'),('سلسلة');
    INSERT INTO product_variants(product_id,unit_id,sku,cost_minor,price_minor)
      SELECT 1,id,'Bracelet',500,1250 FROM units WHERE code='pcs';
    INSERT INTO product_variants(product_id,unit_id,sku,cost_minor,price_minor)
      SELECT 2,id,'Chain',500,1250 FROM units WHERE code='m';
    INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled)
      VALUES(1,1,'opening',10),(2,1,'opening',3000);
    INSERT INTO sales(invoice_no,user_id) VALUES('TEST-1',1);
  `)
}

function fresh(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  seed(db,CURRENT_SCHEMA_VERSION)
  return db
}

// As in checkout, the caller owns the stock + line transaction.
function post(db, {variant=1, sku='Bracelet', unit='pcs', qty=2, gross=2500, original=null} = {}) {
  db.exec('BEGIN IMMEDIATE')
  try {
    const movement = db.prepare(`INSERT INTO stock_movements
      (variant_id,user_id,movement_type,quantity_change_scaled) VALUES(?,1,?,?)`)
      .run(variant,original ? 'customer_return' : 'sale',original ? qty : -qty)
    const line = db.prepare(`INSERT INTO sale_items
      (sale_id,variant_id,movement_id,original_item_id,sku,item_name,unit_code,
       quantity_scaled,unit_price_minor,unit_cost_minor,gross_minor)
      VALUES(1,?,?,?,?,?,?,?,1250,500,?)`)
      .run(variant,movement.lastInsertRowid,original,sku,variant===1?'سوار':'سلسلة',unit,qty,gross)
    db.exec('COMMIT')
    return line.lastInsertRowid
  } catch (err) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw err
  }
}

for (const [label,fields] of [
  ['another variant SKU',{sku:'Chain'}],
  ['a different unit',{unit:'kg'}],
  ['case drift in the SKU',{sku:'bracelet'}],
  ['case drift in the unit',{unit:'PCS'}]
]) {
  test('sale rejects '+label+' and caller rolls back stock',t=>{
    const db=fresh(t)
    assert.throws(()=>post(db,fields),/Sale SKU or unit mismatch/)
    assert.equal(db.prepare('SELECT count(*) AS n FROM sale_items').get().n,0)
    assert.equal(db.prepare('SELECT count(*) AS n FROM stock_movements').get().n,2)
  })
}

test('pieces and fractional meters retain the existing rounding checks',t=>{
  const db=fresh(t)
  post(db)
  const chain={variant:2,sku:'Chain',unit:'m',qty:250}
  assert.throws(()=>post(db,{...chain,gross:312}),/Incorrect line gross/)
  post(db,{...chain,gross:313})
  assert.equal(db.prepare('SELECT net_minor FROM sale_balances').get().net_minor,2813)
  assert.equal(db.prepare('SELECT quantity_scaled FROM inventory_balances WHERE variant_id=2').get().quantity_scaled,2750)
})

test('returns follow the original invoice after catalog edits, and new sales follow the catalog',t=>{
  const db=fresh(t)
  const original=post(db)
  db.exec("UPDATE product_variants SET sku='NewSKU' WHERE id=1; UPDATE units SET code='each' WHERE code='pcs'")
  const current={sku:'NewSKU',unit:'each'}
  assert.throws(()=>post(db,{...current,original}),/Invalid return/)
  post(db,{original})
  assert.equal(db.prepare('SELECT net_minor FROM sale_balances').get().net_minor,0)
  assert.throws(()=>post(db),/Sale SKU or unit mismatch/)
  post(db,current)
})

function oldShop(t) {
  const root=mkdtempSync(join(tmpdir(),'aura-sales-v12-'))
  const paths=createBackupPaths(root)
  paths.ensureDirectories()
  mkdirSync(join(root,'database'))
  const file=join(root,'database','aura-pos.db')
  const db=new DatabaseSync(file)
  t.after(()=>{
    if(db.isOpen) db.close()
    rmSync(root,{recursive:true,force:true,maxRetries:5})
  })
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL')
  seed(db,12) // Historical fixture for the specific migration introduced in 013.
  const options={paths,migrations,createBackupService,createBackupValidator,appVersion:'1.0.0'}
  return {db,paths,file,options}
}

test('protected upgrade preserves old invoice snapshots and restore reapplies the new rule',async t=>{
  const {db,paths,file,options}=oldShop(t)
  const legacy={sku:'OldSKU',unit:'old-unit'}
  const original=post(db,legacy)
  const before=db.prepare('SELECT * FROM sale_items').all()
  const report=await runProtectedUpgrade(db,options)
  assert.equal(report.from,12)
  assert.equal(report.status,'upgraded')
  assert.equal(report.to,CURRENT_SCHEMA_VERSION)
  assert.deepEqual(db.prepare('SELECT * FROM sale_items').all(),before)
  const checked=await createBackupValidator(paths,migrations).validateBackup(report.backupId)
  assert.equal(checked.ok,true)
  assert.equal(checked.data.backup.kind,'upgrade')
  assert.equal(checked.data.backup.schemaVersion,12)
  assert.equal(checked.data.requiresMigration,true)
  assert.throws(()=>post(db,legacy),/Sale SKU or unit mismatch/)
  post(db,{...legacy,original})
  assert.equal((await runProtectedUpgrade(db,options)).status,'current')
  assert.equal(readdirSync(paths.directories.upgrade).length,2)
  db.close()
  const restored=await createBackupRestoreService(options).restoreOffline({backupId:report.backupId,confirmed:true})
  assert.equal(restored.ok,true,JSON.stringify(restored))
  const reopened=new DatabaseSync(file)
  try {
    assert.equal(reopened.prepare('PRAGMA user_version').get().user_version,CURRENT_SCHEMA_VERSION)
    assert.deepEqual(reopened.prepare('SELECT * FROM sale_items').all(),before)
    assert.throws(()=>post(reopened,legacy),/Sale SKU or unit mismatch/)
    assert.deepEqual(reopened.prepare('PRAGMA foreign_key_check').all(),[])
    assert.equal(reopened.prepare('PRAGMA integrity_check').get().integrity_check,'ok')
  } finally { reopened.close() }
})

test('failed pre-upgrade backup leaves version 12 and its sales unchanged',async t=>{
  const {db,options}=oldShop(t)
  post(db)
  const before=db.prepare('SELECT * FROM sale_items').all()
  await assert.rejects(runProtectedUpgrade(db,{
    ...options,createBackupService:()=>({createBackup:async()=>({ok:false,code:'INSUFFICIENT_SPACE'})})
  }),/UPGRADE_BACKUP_FAILED_INSUFFICIENT_SPACE/)
  assert.equal(db.prepare('PRAGMA user_version').get().user_version,12)
  assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name='check_sale_variant_snapshot'").get().n,0)
  assert.deepEqual(db.prepare('SELECT * FROM sale_items').all(),before)
  assert.equal(db.isTransaction,false)
})
