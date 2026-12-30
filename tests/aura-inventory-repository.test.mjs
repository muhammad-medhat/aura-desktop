import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { runMigrations } from '../src/main/database/migrate.ts'
import { createInventoryRepository } from '../src/main/database/inventoryRepository.ts'
import { parseUnitQuantity, formatUnitQuantity } from '../src/shared/unitQuantity.ts'

function ok(result) {
  assert.equal(result.ok, true, JSON.stringify(result))
  return result.data
}

function setup(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => { if (db.isOpen) db.close() })
  db.exec('PRAGMA foreign_keys=ON')
  runMigrations(db)
  db.exec(`
    INSERT INTO users(id,role_id,username,display_name,password_hash)
      SELECT 1,id,'owner','Owner','fixture' FROM roles WHERE code='admin';
    INSERT INTO categories(id,name_en) VALUES(1,'Accessories'),(2,'Fabric');
    INSERT INTO products(id,category_id,name_ar,name_en) VALUES
      (1,1,'خاتم','Ring'),(2,2,NULL,'Cord'),(3,NULL,'سوار',NULL);
    INSERT INTO product_variants(id,product_id,unit_id,name_ar,name_en,sku,barcode,cost_minor,price_minor,low_stock_threshold_scaled)
      VALUES(1,1,(SELECT id FROM units WHERE code='pcs'),'ذهبي','Gold','RG-A','001Z',50,100,2),
            (2,1,(SELECT id FROM units WHERE code='pcs'),'فضي','Silver','RG-B',NULL,60,120,2),
            (3,2,(SELECT id FROM units WHERE code='m'),NULL,NULL,'C%_1','00078',70,150,500),
            (4,3,(SELECT id FROM units WHERE code='pcs'),NULL,NULL,'BR-4',NULL,40,80,0);
    INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled)
      VALUES(1,1,'opening',2),(3,1,'opening',1250),(4,1,'opening',1),(4,1,'sale',-1);
  `)
  const repo = createInventoryRepository(db)
  const ids = filter => ok(repo.listBalances(filter)).items.map(row => row.variantId)
  return { db, repo, ids }
}

test('single variant and list agree on exact fields and count token', t => {
  const {repo} = setup(t)
  const item = ok(repo.getBalance(1))
  assert.deepEqual(item, {
    variantId:1, productId:1, productName:{nameAr:'خاتم',nameEn:'Ring'},
    variantName:{nameAr:'ذهبي',nameEn:'Gold'}, sku:'RG-A', barcode:'001Z',
    unit:{code:'pcs',nameAr:'قطعة',nameEn:'Piece',decimalPlaces:0},
    active:true, quantityScaled:2, lowStockThresholdScaled:2, isLowStock:true, latestMovementId:1
  })
  assert.deepEqual(ok(repo.listBalances({search:'001Z'})).items,[item])
})

test('literal bilingual product, variant, SKU and barcode search', t => {
  const {ids} = setup(t)
  for (const search of ['خات',' RING ','rg-']) assert.deepEqual(ids({search}),[1,2])
  for (const search of ['ذهبي','gOLd','rg-A','001Z']) assert.deepEqual(ids({search}),[1])
  for (const search of ['%','_','00078','CoRd']) assert.deepEqual(ids({search}),[3])
  for (const search of ['001z',"' OR 1=1 --"]) assert.deepEqual(ids({search}),[])
  assert.deepEqual(ids({search:'سوار'}),[4])
})

test('category filters distinguish unassigned, omitted and specific categories', t => {
  const {ids} = setup(t)
  assert.deepEqual(ids({categoryId:null}),[4])
  assert.deepEqual(ids({categoryId:1,search:'ring',stock:'out',active:true}),[2])
  assert.deepEqual(ids({categoryId:999}),[])
  assert.equal(ids().length,4)
})

test('zero, below, equal and above threshold with and without prior movements', t => {
  const {db,repo,ids} = setup(t)
  assert.deepEqual(ids({stock:'low'}),[1])
  assert.deepEqual(ids({stock:'normal'}),[3])
  assert.deepEqual(ids({stock:'out'}),[2,4])
  assert.equal(ok(repo.getBalance(2)).latestMovementId,null)
  assert.equal(ok(repo.getBalance(4)).latestMovementId,4)
  assert.equal(ok(repo.getBalance(2)).isLowStock,true)
  db.exec("INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled) VALUES(1,1,'sale',-1)")
  assert.deepEqual(ids({stock:'low'}),[1])
})

test('fractional changes preserve scaled units and latest movement even when total returns', t => {
  const {db,repo} = setup(t)
  const original = ok(repo.getBalance(3))
  const post = db.prepare("INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled,notes) VALUES(3,1,'adjustment',?,'Count')")
  const delta = parseUnitQuantity('٠٫٧٥٠',3)
  post.run(-delta)
  const low = ok(repo.getBalance(3))
  assert.equal(formatUnitQuantity(low.quantityScaled,low.unit.decimalPlaces),'0.500')
  assert.equal(low.isLowStock,true)
  post.run(delta)
  const next = ok(repo.getBalance(3))
  assert.equal(next.quantityScaled,original.quantityScaled)
  assert.ok(next.latestMovementId > original.latestMovementId)
})

test('effective active flag includes product, variant and unit', t => {
  const {db,repo,ids} = setup(t)
  db.exec("UPDATE product_variants SET is_active=0 WHERE id=2; UPDATE products SET is_active=0 WHERE id=3; UPDATE units SET is_active=0 WHERE code='m'")
  assert.deepEqual(ids({active:true}),[1])
  assert.deepEqual(ids({active:false}),[3,2,4])
  assert.equal(ok(repo.getBalance(3)).active,false)
  assert.equal(ids().length,4)
})

test('stable pages use product and variant IDs to resolve equal labels', t => {
  const {db,repo,ids} = setup(t)
  db.exec("UPDATE products SET name_en='Same',name_ar=NULL")
  assert.deepEqual(ids({limit:2}),[1,2])
  assert.equal(ok(repo.listBalances({limit:2})).more,true)
  assert.deepEqual(ids({limit:2,offset:2}),[3,4])
  assert.equal(ok(repo.listBalances({limit:2,offset:2})).more,false)
  assert.deepEqual(ok(repo.listBalances({offset:4})),{items:[],more:false})
  assert.deepEqual(ids({stock:'out',offset:1,limit:1}),[4])
})

test('invalid IDs, flags, pagination, hidden fields and accessors fail safely', t => {
  const {repo} = setup(t)
  const invalid = {ok:false,code:'INVALID_INPUT'}
  for (const id of [-1,0,1.5,'1',null,2**53]) assert.deepEqual(repo.getBalance(id),invalid)
  assert.deepEqual(repo.getBalance(99),{ok:false,code:'NOT_FOUND'})
  let invoked = false
  for (const f of [null,[],{limit:0},{limit:101},{limit:null},{offset:1.5},{offset:-1},
    {active:1},{stock:'all'},{categoryId:0},{search:1},{search:'x'.repeat(151)},
    {search:'a\u0000b'},{userId:1},Object.create({active:true}),
    Object.defineProperty({},'limit',{value:1}),{get search(){invoked=true;return ''}}]) {
    assert.deepEqual(repo.listBalances(f),invalid)
  }
  assert.equal(invoked,false)
})

test('reads preserve caller transaction and hide SQLite failures', t => {
  const {repo,db} = setup(t)
  db.exec("BEGIN; INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled) VALUES(1,1,'sale',-1)")
  assert.equal(ok(repo.getBalance(1)).quantityScaled,1)
  assert.equal(db.isTransaction,true)
  db.exec('ROLLBACK')
  assert.equal(ok(repo.getBalance(1)).quantityScaled,2)
  db.close()
  assert.deepEqual(repo.listBalances(),{ok:false,code:'FAILED'})
})

function postHistory(db) {
  db.exec(`INSERT INTO users(id,role_id,username,display_name,password_hash)
    SELECT 2,id,'staff','Employee','fixture' FROM roles WHERE code='manager'`)
  const insert = db.prepare(`INSERT INTO stock_movements
    (variant_id,user_id,movement_type,quantity_change_scaled,notes,created_at)
    VALUES(3,2,?,?,?,'2030-01-01 09:00:00')`)
  for (const [type, delta, note] of [
    ['purchase',500,null], ['sale',-250,null], ['customer_return',100,null],
    ['supplier_return',-200,null], ['damage',-50,'تالف'], ['adjustment',-25,'Count'],
    ['adjustment',10,'Manual receipt']
  ]) insert.run(type,delta,note)
}

test('all seven movement types preserve direction, fractional scale and employee IDs', t => {
  const {db,repo} = setup(t)
  postHistory(db)
  const page = ok(repo.getHistory({variantId:3}))
  assert.equal(page.more,false)
  assert.deepEqual(page.items.map(m=>[m.movementType,m.quantityChangeScaled]),[
    ['adjustment',10],['adjustment',-25],['damage',-50],['supplier_return',-200],
    ['customer_return',100],['sale',-250],['purchase',500],['opening',1250]
  ])
  assert.deepEqual(page.items[2],{
    id:9,variantId:3,userId:2,movementType:'damage',quantityChangeScaled:-50,
    notes:'تالف',createdAt:'2030-01-01 09:00:00'
  })
  assert.equal(page.items.at(-1).userId,1)
  assert.equal(page.items.at(-1).notes,null)
  const balance = ok(repo.getBalance(3))
  assert.equal(page.items[0].id,balance.latestMovementId)
  assert.equal(page.items.reduce((n,m)=>n+m.quantityChangeScaled,0),balance.quantityScaled)
  for (const movementType of new Set(page.items.map(m=>m.movementType))) {
    assert.deepEqual(ok(repo.getHistory({variantId:3,movementType})).items,
      page.items.filter(m=>m.movementType===movementType))
  }
})

test('exclusive cursor remains stable after insert and ignores other variants', t => {
  const {db,repo} = setup(t)
  postHistory(db)
  const query = {variantId:3,limit:3}
  const first = ok(repo.getHistory(query))
  assert.equal(first.more,true)
  db.exec("INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled,notes) VALUES(3,1,'adjustment',1,'Later')")
  const second = ok(repo.getHistory({...query,beforeId:first.items.at(-1).id}))
  const third = ok(repo.getHistory({...query,beforeId:second.items.at(-1).id}))
  assert.equal(second.more,true)
  assert.equal(third.more,false)
  assert.deepEqual([...first.items,...second.items,...third.items].map(m=>m.id),[11,10,9,8,7,6,5,2])
  assert.equal(ok(repo.getHistory(query)).items[0].id,12)
})

test('type filtering precedes cursor pagination, exactly full final page has no more', t => {
  const {db,repo} = setup(t)
  postHistory(db)
  const q = {variantId:3,movementType:'adjustment',limit:1}
  const first = ok(repo.getHistory(q))
  assert.equal(first.more,true)
  const last = ok(repo.getHistory({...q,beforeId:first.items[0].id}))
  assert.equal(last.more,false)
  assert.deepEqual(last.items.map(m=>m.id),[10])
  assert.deepEqual(ok(repo.getHistory({...q,beforeId:10})),{items:[],more:false})
})

test('empty, unmatched, missing and archived histories are distinct', t => {
  const {db,repo} = setup(t)
  assert.deepEqual(repo.getHistory({variantId:999}),{ok:false,code:'NOT_FOUND'})
  for (const q of [{variantId:2},{variantId:1,movementType:'damage'},{variantId:1,beforeId:1}]) {
    assert.deepEqual(ok(repo.getHistory(q)),{items:[],more:false})
  }
  const before = ok(repo.getHistory({variantId:4}))
  db.exec("UPDATE products SET is_active=0; UPDATE product_variants SET is_active=0; UPDATE users SET is_active=0,display_name='Changed'")
  assert.deepEqual(ok(repo.getHistory({variantId:4})),before)
  assert.equal(before.items.length,2)
})

test('default page size 25 and maximum 100', t => {
  const {db,repo} = setup(t)
  const insert = db.prepare("INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled,notes) VALUES(2,1,'adjustment',1,'Receipt')")
  for (let i=0;i<101;i++) insert.run()
  assert.equal(ok(repo.getHistory({variantId:2})).items.length,25)
  const page = ok(repo.getHistory({variantId:2,limit:100}))
  assert.equal(page.items.length,100)
  assert.equal(page.more,true)
  assert.equal(ok(repo.getHistory({variantId:2,beforeId:page.items.at(-1).id})).items.length,1)
})

test('history rejects malformed filters without executing accessors', t => {
  const {repo} = setup(t)
  let touched = false
  for (const f of [undefined,null,[],{},Object.create({variantId:1}),{variantId:1,userId:2},
    {variantId:1,offset:2},{get variantId(){ touched=true; return 1 }},
    ...[0,-1,1.5,null,'1',2**53].flatMap(n=>[{variantId:n},{variantId:1,beforeId:n},{variantId:1,limit:n}]),
    {variantId:1,limit:101},...['unknown','constructor','__proto__',null,"sale' OR 1=1 --"].map(movementType=>({variantId:1,movementType}))]) {
    assert.deepEqual(repo.getHistory(f),{ok:false,code:'INVALID_INPUT'})
  }
  assert.equal(touched,false)
})

test('history preserves caller transactions, handles rollback and hides internal errors', t => {
  const {db,repo} = setup(t)
  db.exec("BEGIN; INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled) VALUES(2,1,'opening',5)")
  assert.equal(ok(repo.getHistory({variantId:2})).items.length,1)
  assert.equal(db.isTransaction,true)
  db.exec('ROLLBACK')
  assert.equal(ok(repo.getHistory({variantId:2})).items.length,0)
  db.close()
  assert.deepEqual(repo.getHistory({variantId:2}),{ok:false,code:'FAILED'})
})

const admin = { actorId: 1, reauthorize: () => true }
const opening = { variantId: 2, quantityScaled: 4, notes: '  جرد أول المدة  ' }
const receipt = { variantId: 2, quantityScaled: 2, reason: '  Delivery  ' }

test('direct opening records the employee and rejects any prior history, even depleted', t => {
  const { repo } = setup(t)
  const { movement, balance } = ok(repo.recordOpening(opening, admin))
  assert.equal(movement.userId, 1)
  assert.equal(movement.notes, 'جرد أول المدة')
  assert.equal(movement.movementType, 'opening')
  assert.equal(balance.quantityScaled, 4)
  assert.equal(balance.latestMovementId, movement.id)
  for (const variantId of [1, 2, 4]) {
    assert.equal(repo.recordOpening({ ...opening, variantId }, admin).code, 'OPENING_NOT_FIRST')
  }
  assert.deepEqual(ok(repo.getHistory({ variantId: 2 })).items, [movement])
})

test('manual receipt may be first, preserves cost and prevents a later opening', t => {
  const { repo, db } = setup(t)
  db.exec(`INSERT INTO users(id,role_id,username,display_name,password_hash)
    SELECT 2,id,'manager01','Manager','fixture' FROM roles WHERE code='manager'`)
  const result = ok(repo.receiveStock(receipt, { ...admin, actorId: 2 }))
  assert.equal(result.movement.userId, 2)
  assert.equal(result.movement.movementType, 'adjustment')
  assert.equal(result.movement.notes, 'Receipt: Delivery')
  assert.equal(result.balance.quantityScaled, 2)
  assert.equal(repo.recordOpening(opening, admin).code, 'OPENING_NOT_FIRST')
  assert.equal(db.prepare('SELECT cost_minor FROM product_variants WHERE id=2').get().cost_minor, 60)
  assert.equal(db.prepare('SELECT count(*) n FROM purchases').get().n, 0)
})

test('fractional opening and delivery use exact scaled integers', t => {
  const { repo, db } = setup(t)
  db.exec(`INSERT INTO product_variants(id,product_id,unit_id,name_en,sku,cost_minor,price_minor)
    SELECT 5,1,id,'Long','RG-M',50,100 FROM units WHERE code='m'`)
  const places = ok(repo.getBalance(5)).unit.decimalPlaces
  const quantityScaled = parseUnitQuantity('١٫٢٥٠', places)
  ok(repo.recordOpening({ ...opening, variantId: 5, quantityScaled }, admin))
  const change = ok(repo.receiveStock({ ...receipt, variantId: 5, quantityScaled: parseUnitQuantity('0.001', places) }, admin))
  assert.equal(formatUnitQuantity(change.balance.quantityScaled, places), '1.251')
  assert.deepEqual(change.balance, ok(repo.getBalance(5)))
})

test('both commands reject missing reasons, unsafe quantities and caller-controlled fields', t => {
  const { repo } = setup(t)
  for (const [post, input, key] of [[repo.recordOpening, opening, 'notes'], [repo.receiveStock, receipt, 'reason']]) {
    for (const quantityScaled of [0, -1, 0.1, '1', null, NaN, Infinity, 2 ** 53]) {
      assert.equal(post({ ...input, quantityScaled }, admin).code, 'INVALID_QUANTITY')
    }
    for (const value of [undefined, ' ', '\u200b', null]) {
      assert.equal(post({ ...input, [key]: value }, admin).code, 'REASON_REQUIRED')
    }
    for (const extra of [{ userId: 1 }, { movementType: 'purchase' }, { [key]: 'x'.repeat(501) }, { [key]: 'a\0b' }]) {
      assert.equal(post({ ...input, ...extra }, admin).code, 'INVALID_INPUT')
    }
  }
  assert.equal(repo.receiveStock({ ...receipt, variantId: 1, quantityScaled: Number.MAX_SAFE_INTEGER }, admin).code, 'INVALID_QUANTITY')
  assert.equal(ok(repo.getBalance(2)).latestMovementId, null)
})

test('authorization runs under lock and rejects missing, disabled or cashier actors', t => {
  const { db, repo } = setup(t)
  let locked = false
  assert.equal(repo.receiveStock(receipt, {actorId: 1, reauthorize() {
    locked = db.isTransaction
    return false
  }}).code, 'FORBIDDEN')
  assert.equal(locked, true)
  db.exec(`INSERT INTO users(id,role_id,username,display_name,password_hash,is_active)
    SELECT 2,id,'cashier01','Clerk','fixture',1 FROM roles WHERE code='cashier'
    UNION ALL SELECT 3,id,'manager02','Manager','fixture',0 FROM roles WHERE code='manager'`)
  for (const actorId of [2, 3, 999]) {
    assert.equal(repo.recordOpening(opening, { ...admin, actorId }).code, 'FORBIDDEN')
  }
  assert.equal(ok(repo.getBalance(2)).latestMovementId, null)
})

test('missing and inactive dependencies cannot receive stock', t => {
  const { db, repo } = setup(t)
  assert.equal(repo.receiveStock({ ...receipt, variantId: 99 }, admin).code, 'NOT_FOUND')
  db.exec('UPDATE product_variants SET is_active=0 WHERE id=2')
  assert.equal(repo.receiveStock(receipt, admin).code, 'INACTIVE')
  assert.equal(db.isTransaction, false)
})

test('nested writes preserve caller work and late failures roll back the inserted row', t => {
  const { db, repo } = setup(t)
  db.exec('BEGIN')
  assert.equal(repo.receiveStock(receipt, admin).code, 'BUSY')
  assert.equal(db.isTransaction, true)
  db.exec(`ROLLBACK;
    CREATE TEMP TRIGGER late_failure AFTER INSERT ON stock_movements
    BEGIN SELECT RAISE(FAIL, 'internal'); END;`)
  for (const result of [repo.recordOpening(opening, admin), repo.receiveStock(receipt, admin)]) {
    assert.deepEqual(result, { ok: false, code: 'FAILED' })
  }
  assert.equal(db.isTransaction, false)
  assert.equal(ok(repo.getBalance(2)).latestMovementId, null)
  db.exec('DROP TRIGGER late_failure')
  assert.equal(ok(repo.recordOpening(opening, admin)).balance.quantityScaled, 4)
})

test('competing writer sees BUSY and rechecks first movement after commit', t => {
  const { db } = setup(t)
  const dir = mkdtempSync(join(tmpdir(), 'aura-opening-'))
  const path = join(dir, 'stock.db')
  db.prepare('VACUUM INTO ?').run(path)
  const first = new DatabaseSync(path)
  const second = new DatabaseSync(path)
  t.after(() => {
    second.close()
    first.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const repo = createInventoryRepository(second)
  first.exec(`BEGIN IMMEDIATE;
    INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled,notes)
    VALUES(2,1,'opening',7,'First count')`)
  assert.equal(repo.recordOpening(opening, admin).code, 'BUSY')
  assert.equal(second.isTransaction, false)
  first.exec('COMMIT')
  assert.equal(repo.recordOpening(opening, admin).code, 'OPENING_NOT_FIRST')
  assert.equal(ok(repo.getBalance(2)).quantityScaled, 7)
})

const damage = { variantId: 1, quantityScaled: 1, reason: '  كسر أثناء النقل  ' }

test('damage records a signed movement, trimmed reason and trusted employee, preserving history', t => {
  const { db, repo } = setup(t)
  db.exec(`INSERT INTO users(id,role_id,username,display_name,password_hash)
    SELECT 2,id,'stockmanager','Manager','fixture' FROM roles WHERE code='manager'`)
  const previous = ok(repo.getHistory({ variantId: 1 })).items
  const { movement, balance } = ok(repo.recordDamage(damage, { ...admin, actorId: 2 }))
  assert.equal(movement.movementType, 'damage')
  assert.equal(movement.notes, 'كسر أثناء النقل')
  assert.equal(movement.userId, 2)
  assert.equal(movement.quantityChangeScaled, -1)
  assert.equal(balance.latestMovementId, movement.id)
  assert.equal(balance.quantityScaled, 1)
  assert.deepEqual(ok(repo.getHistory({ variantId: 1 })).items, [movement, ...previous])
  assert.deepEqual(ok(repo.getHistory({ variantId: 1, movementType: 'damage' })).items, [movement])
})

test('fractional damage crosses the threshold, permits exact depletion and stops at zero', t => {
  const { repo } = setup(t)
  const places = ok(repo.getBalance(3)).unit.decimalPlaces
  const deduct = text => repo.recordDamage({
    ...damage, variantId: 3, quantityScaled: parseUnitQuantity(text, places)
  }, admin)
  const first = ok(deduct('٠٫٧٥١'))
  assert.equal(first.movement.quantityChangeScaled, -751)
  assert.equal(formatUnitQuantity(first.balance.quantityScaled, places), '0.499')
  assert.equal(first.balance.isLowStock, true)
  assert.equal(deduct('0.500').code, 'INSUFFICIENT_STOCK')
  assert.deepEqual(ok(repo.getBalance(3)), first.balance)
  const last = ok(deduct('0.499'))
  assert.equal(last.balance.quantityScaled, 0)
  assert.equal(deduct('0.001').code, 'INSUFFICIENT_STOCK')
  assert.deepEqual(ok(repo.getBalance(3)), last.balance)
  assert.equal(repo.recordDamage({ ...damage, variantId: 2 }, admin).code, 'INSUFFICIENT_STOCK')
  assert.equal(ok(repo.getBalance(2)).latestMovementId, null)
})

test('damage requires a positive magnitude, visible reason and trusted fields', t => {
  const { repo } = setup(t)
  const before = ok(repo.getBalance(1))
  const post = fields => repo.recordDamage({ ...damage, ...fields }, admin).code
  for (const quantityScaled of [0, -1, 0.5, '1', NaN, Infinity, 2 ** 53, undefined]) {
    assert.equal(post({ quantityScaled }), 'INVALID_QUANTITY')
  }
  for (const reason of [null, undefined, '', '  ', '\u200b']) {
    assert.equal(post({ reason }), 'REASON_REQUIRED')
  }
  for (const fields of [{ userId: 8 }, { movementType: 'sale' }, { reason: 'x'.repeat(501) }, { reason: 'a\0b' }]) {
    assert.equal(post(fields), 'INVALID_INPUT')
  }
  assert.deepEqual(ok(repo.getBalance(1)), before)
})

test('damage rejects denied sessions, unknown employees, missing and archived items', t => {
  const { db, repo } = setup(t)
  assert.equal(repo.recordDamage(damage, { ...admin, reauthorize: () => false }).code, 'FORBIDDEN')
  assert.equal(repo.recordDamage(damage, { ...admin, actorId: 99 }).code, 'FORBIDDEN')
  assert.equal(repo.recordDamage({ ...damage, variantId: 99 }, admin).code, 'NOT_FOUND')
  db.exec('UPDATE product_variants SET is_active=0 WHERE id=4')
  assert.equal(repo.recordDamage({ ...damage, variantId: 4 }, admin).code, 'INACTIVE')
  assert.equal(db.isTransaction, false)
  assert.equal(ok(repo.getBalance(1)).quantityScaled, 2)
})

test('damage preserves an outer transaction and rolls back after an insert failure', t => {
  const { db, repo } = setup(t)
  const before = ok(repo.getBalance(1))
  db.exec('BEGIN')
  assert.equal(repo.recordDamage(damage, admin).code, 'BUSY')
  assert.equal(db.isTransaction, true)
  db.exec(`ROLLBACK;
    CREATE TEMP TRIGGER reject_damage AFTER INSERT ON stock_movements
    WHEN NEW.movement_type='damage' BEGIN SELECT RAISE(FAIL,'private error'); END;`)
  assert.deepEqual(repo.recordDamage(damage, admin), { ok: false, code: 'FAILED' })
  assert.equal(db.isTransaction, false)
  assert.deepEqual(ok(repo.getBalance(1)), before)
  assert.deepEqual(ok(repo.getHistory({ variantId: 1, movementType: 'damage' })).items, [])
  db.exec('DROP TRIGGER reject_damage')
  assert.equal(ok(repo.recordDamage(damage, admin)).balance.quantityScaled, 1)
})

test('damage rechecks available stock after a competing sale commits', t => {
  const { db } = setup(t)
  const dir = mkdtempSync(join(tmpdir(), 'aura-damage-'))
  const path = join(dir, 'stock.db')
  db.prepare('VACUUM INTO ?').run(path)
  const seller = new DatabaseSync(path)
  const manager = new DatabaseSync(path)
  t.after(() => {
    manager.close()
    seller.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const repo = createInventoryRepository(manager)
  const request = { ...damage, quantityScaled: 2 }
  seller.exec(`BEGIN IMMEDIATE;
    INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled)
    VALUES(1,1,'sale',-1)`)
  assert.equal(repo.recordDamage(request, admin).code, 'BUSY')
  seller.exec('COMMIT')
  assert.equal(repo.recordDamage(request, admin).code, 'INSUFFICIENT_STOCK')
  assert.equal(ok(repo.getBalance(1)).quantityScaled, 1)
  assert.equal(ok(repo.recordDamage(damage, admin)).balance.quantityScaled, 0)
})

function countRequest(repo, variantId, countedQuantityScaled) {
  const { latestMovementId } = ok(repo.getBalance(variantId))
  return { variantId, countedQuantityScaled, expectedLatestMovementId: latestMovementId, reason: '  جرد فعلي  ' }
}

test('physical count posts only the difference, tracks the employee and preserves history', t => {
  const { repo, db } = setup(t)
  db.exec(`INSERT INTO users(id,role_id,username,display_name,password_hash)
    SELECT 2,id,'counter','Counter','fixture' FROM roles WHERE code='manager'`)
  const manager = { ...admin, actorId: 2 }
  const history = ok(repo.getHistory({ variantId: 1 })).items
  const request = countRequest(repo, 1, 7)
  const up = ok(repo.reconcileCount(request, manager))
  assert.equal(up.movement.quantityChangeScaled, 5)
  assert.equal(up.movement.movementType, 'adjustment')
  assert.equal(up.movement.notes, 'Count: جرد فعلي')
  assert.equal(up.movement.userId, 2)
  assert.equal(up.balance.quantityScaled, 7)
  assert.equal(repo.reconcileCount(request, manager).code, 'STALE_STOCK')
  const down = ok(repo.reconcileCount(countRequest(repo, 1, 0), manager))
  assert.equal(down.movement.quantityChangeScaled, -7)
  assert.equal(down.balance.quantityScaled, 0)
  assert.deepEqual(ok(repo.getHistory({ variantId: 1 })).items, [down.movement, up.movement, ...history])
})

test('fractional recounts are exact and a matching count leaves the movement ID unchanged', t => {
  const { repo } = setup(t)
  const target = parseUnitQuantity('٠٫٤٨٠', 3)
  const change = ok(repo.reconcileCount(countRequest(repo, 3, target), admin))
  assert.equal(change.movement.quantityChangeScaled, -770)
  assert.equal(change.balance.quantityScaled, 480)
  assert.equal(repo.reconcileCount(countRequest(repo, 3, target), admin).code, 'NO_CHANGE')
  assert.deepEqual(ok(repo.getBalance(3)), change.balance)
})

test('null means no history and unrelated variants do not invalidate a count', t => {
  const { repo } = setup(t)
  const first = countRequest(repo, 2, 3)
  assert.equal(first.expectedLatestMovementId, null)
  assert.equal(repo.reconcileCount(countRequest(repo, 2, 0), admin).code, 'NO_CHANGE')
  ok(repo.recordDamage(damage, admin))
  assert.equal(ok(repo.reconcileCount(first, admin)).movement.quantityChangeScaled, 3)
  assert.equal(repo.reconcileCount(first, admin).code, 'STALE_STOCK')
  assert.equal(repo.recordOpening(opening, admin).code, 'OPENING_NOT_FIRST')
})

test('counts require explicit tokens, valid quantities, visible reasons and authorization', t => {
  const { repo } = setup(t)
  const request = countRequest(repo, 1, 5)
  const post = extra => repo.reconcileCount({ ...request, ...extra }, admin).code
  for (const expectedLatestMovementId of [undefined, -1, 0, 1.1, '1', 2 ** 53]) {
    assert.equal(post({ expectedLatestMovementId }), 'INVALID_INPUT')
  }
  const missing = { ...request }
  delete missing.expectedLatestMovementId
  assert.equal(repo.reconcileCount(missing, admin).code, 'INVALID_INPUT')
  for (const countedQuantityScaled of [-1, 0.5, NaN, Infinity, '2', 2 ** 53, null]) {
    assert.equal(post({ countedQuantityScaled }), 'INVALID_QUANTITY')
  }
  for (const reason of [undefined, null, ' ', '\u200b']) assert.equal(post({ reason }), 'REASON_REQUIRED')
  for (const extra of [{ reason: 'x'.repeat(501) }, { userId: 1 }, { quantityScaled: 3 }]) {
    assert.equal(post(extra), 'INVALID_INPUT')
  }
  assert.equal(repo.reconcileCount(request, { ...admin, reauthorize: () => false }).code, 'FORBIDDEN')
  assert.equal(repo.reconcileCount(request, { ...admin, actorId: 99 }).code, 'FORBIDDEN')
  assert.equal(ok(repo.getBalance(1)).latestMovementId, request.expectedLatestMovementId)
})

test('a count rolls back a late failure and never takes ownership of a caller transaction', t => {
  const { repo, db } = setup(t)
  const request = countRequest(repo, 1, 0)
  const before = ok(repo.getBalance(1))
  db.exec('BEGIN')
  assert.equal(repo.reconcileCount(request, admin).code, 'BUSY')
  assert.equal(db.isTransaction, true)
  db.exec(`ROLLBACK;
    CREATE TEMP TRIGGER fail_count AFTER INSERT ON stock_movements
    BEGIN SELECT RAISE(FAIL,'private error'); END;`)
  assert.deepEqual(repo.reconcileCount(request, admin), { ok: false, code: 'FAILED' })
  assert.equal(db.isTransaction, false)
  assert.deepEqual(ok(repo.getBalance(1)), before)
  db.exec('DROP TRIGGER fail_count')
  assert.equal(ok(repo.reconcileCount(request, admin)).balance.quantityScaled, 0)
})

test('two writers cannot reconcile stale counts even after offsetting movements', t => {
  const { db } = setup(t)
  const dir = mkdtempSync(join(tmpdir(), 'aura-count-'))
  const path = join(dir, 'stock.db')
  db.prepare('VACUUM INTO ?').run(path)
  const a = new DatabaseSync(path)
  const b = new DatabaseSync(path)
  t.after(() => {
    a.close()
    b.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const first = createInventoryRepository(a)
  const second = createInventoryRepository(b)
  const stale = countRequest(second, 1, 4)
  a.exec('BEGIN IMMEDIATE')
  assert.equal(second.reconcileCount(stale, admin).code, 'BUSY')
  a.exec('ROLLBACK')
  ok(first.reconcileCount(countRequest(first, 1, 3), admin))
  assert.equal(second.reconcileCount(stale, admin).code, 'STALE_STOCK')
  const restored = ok(first.recordDamage(damage, admin)).balance
  assert.equal(restored.quantityScaled, 2)
  assert.equal(second.reconcileCount(stale, admin).code, 'STALE_STOCK')
  assert.equal(second.reconcileCount({ ...stale, countedQuantityScaled: 2 }, admin).code, 'STALE_STOCK')
  assert.deepEqual(ok(second.getBalance(1)), restored)
  assert.equal(ok(second.reconcileCount(countRequest(second, 1, 4), admin)).balance.quantityScaled, 4)
})
