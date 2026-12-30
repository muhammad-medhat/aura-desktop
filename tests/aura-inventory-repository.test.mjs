import test from 'node:test'
import assert from 'node:assert/strict'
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
