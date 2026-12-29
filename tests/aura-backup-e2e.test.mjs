import test from 'node:test'
import assert from 'node:assert/strict'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { migrations, CURRENT_SCHEMA_VERSION as currentSchema } from '../scripts/aura-validation-migrations.mjs'
import { createBackupPaths } from '../src/main/backup/backupPaths.ts'
import { createBackupService } from '../src/main/backup/backupService.ts'
import { createBackupHistory } from '../src/main/backup/backupHistory.ts'
import { createBackupValidator, parseMetadata } from '../src/main/backup/backupValidation.ts'
import { createBackupRetention } from '../src/main/backup/backupRetention.ts'
import { createBackupScheduler,latestDue } from '../src/main/backup/backupScheduler.ts'
import { readFileSync } from 'node:fs'
import { runProtectedUpgrade } from '../src/main/backup/preUpgrade.ts'
import { createBackupRestoreService } from '../src/main/backup/backupRestore.ts'
import { recoverBeforeStartup } from '../src/main/backup/startupRecovery.ts'
import { hashPassword, verifyPassword } from '../src/main/services/passwordService.ts'

const secret = 'Disposable fixture only 2026!'
async function shop(t) {
  const root = mkdtempSync(join(tmpdir(), 'aura-e2e-'))
  let db, scheduler
  t.after(async () => {
    await scheduler?.stop()
    if (db?.isOpen) db.close()
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })
  const paths = createBackupPaths(root)
  paths.ensureDirectories()
  mkdirSync(join(root,'database'))
  const file = join(root,'database','aura-pos.db')
  db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON')
  const options = { paths, migrations, appVersion:'1.0.0', createBackupService, createBackupValidator }
  for (const m of migrations.slice(0,11)) db.exec(m.sql)
  db.exec('PRAGMA user_version=11')
  db.prepare("INSERT INTO users(role_id,username,display_name,password_hash) SELECT id,'owner','محمد',? FROM roles WHERE code='admin'").run(await hashPassword(secret))
  db.exec(`
    INSERT INTO settings VALUES('setup.admin_created','1');
    INSERT INTO customers(name) VALUES ('أحمد');
    INSERT INTO products(name_ar) VALUES ('سوار');
    INSERT INTO product_variants(product_id,unit_id,sku,cost_minor,price_minor)
      SELECT 1,id,'SKU',500,1250 FROM units WHERE code='pcs';
    INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled)
      VALUES(1,1,'opening',10);
  `)
  const upgrade = await runProtectedUpgrade(db,options)
  assert.equal(upgrade.status,'upgraded')
  const history = createBackupHistory(paths,parseMetadata)
  const validator = createBackupValidator(paths,migrations)
  assert.equal((await validator.validateBackup(upgrade.backupId)).ok,true)
  const writer = createBackupService(db,paths,'1.0.0')
  const retention = createBackupRetention(paths,history,validator)
  scheduler = createBackupScheduler({db,paths,writer,history,validator,retention,edition:'standard'})
  scheduler.configure({enabled:true,times:['00:00'],weekdays:[0,1,2,3,4,5,6]})
  const restart = () => recoverBeforeStartup(paths,ref=>{
    for (const m of migrations) ref.exec(m.sql)
    ref.exec('PRAGMA user_version=' + currentSchema)
  })
  const restore = backupId => createBackupRestoreService(options).restoreOffline({backupId,confirmed:true})
  const marker = join(dirname(paths.restoreState),'upgrade-state.json')
  return {db,paths,file,validator,writer,retention,scheduler,restart,restore,marker}
}

function sell(db,n) {
  db.exec(`
    BEGIN;
    INSERT INTO sales(invoice_no,user_id,customer_id,customer_name) VALUES('INV-${n}',1,1,'أحمد');
    INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled) VALUES(1,1,'sale',-2);
    INSERT INTO sale_items(sale_id,variant_id,movement_id,sku,item_name,unit_code,quantity_scaled,unit_price_minor,unit_cost_minor,gross_minor)
      VALUES(${n},1,${n+1},'SKU','سوار','pcs',2,1250,500,2500);
    INSERT INTO payments(sale_id,user_id,direction,method,amount_minor) VALUES(${n},1,'receipt','cash',2500);
    COMMIT;
  `)
}
async function checkFile(file,n) {
  const db = new DatabaseSync(file,{readOnly:true})
  try {
    const scalar = sql => Object.values(db.prepare(sql).get())[0]
    assert.equal(scalar('PRAGMA integrity_check'),'ok')
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
    assert.equal(scalar('PRAGMA user_version'),currentSchema)
    assert.equal(scalar('SELECT sum(quantity_change_scaled) FROM stock_movements'),10-2*n)
    assert.equal(scalar('SELECT count(*) FROM sales'),n)
    assert.equal(scalar('SELECT count(*) FROM sale_balances WHERE net_minor=2500 AND paid_minor=2500 AND balance_minor=0'),n)
    assert.equal(scalar('SELECT item_name FROM sale_items LIMIT 1'),'سوار')
    assert.equal(await verifyPassword(secret,scalar("SELECT password_hash FROM users WHERE username='owner' AND is_active=1")),true)
  } finally { db.close() }
}
test('shop upgrade, paid sale, manual snapshot, second sale, automatic snapshot, restore and undo',async t=>{
  const {db,file,paths,writer,validator,scheduler,restore,restart} = await shop(t)
  sell(db,1)
  const saved = await writer.createBackup({kind:'manual'})
  assert.equal(saved.ok,true)
  sell(db,2)
  assert.equal((await scheduler.checkNow()).status,'created')
  assert.equal((await scheduler.checkNow()).status,'covered')
  await scheduler.stop()
  db.close()
  const dir = paths.directories.automatic
  await checkFile(join(dir,readdirSync(dir).find(name=>name.endsWith('.db'))),2)
  const first = await restore(saved.data.id)
  assert.equal(first.ok,true,JSON.stringify(first))
  assert.equal(restart().action,'clean')
  await checkFile(file,1)
  assert.equal((await validator.validateBackup(first.data.safetyBackupId)).ok,true)
  assert.equal((await restore(first.data.safetyBackupId)).ok,true)
  assert.equal(restart().action,'clean')
  await checkFile(file,2)
  assert.equal((await validator.validateBackup(saved.data.id)).ok,true)
  assert.deepEqual(readdirSync(paths.staging),[])
})
test('pending upgrade prevents cleanup and scheduled writes',async t=>{
  const {marker,retention,scheduler,paths} = await shop(t)
  writeFileSync(marker,'{}')
  assert.equal((await retention.preview()).code,'RECOVERY_REQUIRED')
  assert.equal((await scheduler.checkNow()).code,'RECOVERY_REQUIRED')
  assert.deepEqual(readdirSync(paths.directories.automatic),[])
})
test('pending upgrade prevents offline replacement and conflicting recovery',async t=>{
  const {db,paths,file,writer,scheduler,restore,marker,restart} = await shop(t)
  sell(db,1)
  const saved = await writer.createBackup({kind:'manual'})
  sell(db,2)
  await scheduler.stop()
  db.close()
  const original = readFileSync(file)
  writeFileSync(marker,'{}')
  assert.equal(restart().action,'clean') // upgrade module owns a lone upgrade marker
  assert.equal((await restore(saved.data.id)).code,'RECOVERY_REQUIRED')
  writeFileSync(paths.restoreState,'{}',{flag:'wx'})
  assert.equal(restart().reason,'RECOVERY_BUSY')
  assert.equal(readFileSync(marker,'utf8'),'{}')
  assert.deepEqual(readFileSync(file),original)
})
