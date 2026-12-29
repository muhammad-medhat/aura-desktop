import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { runMigrations } from '../src/main/database/migrate.ts'
import { createProductRepository } from '../src/main/database/productRepository.ts'
function fixture(t, authorize = () => true) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec('PRAGMA foreign_keys=ON')
  runMigrations(db)
  db.exec("INSERT INTO users(role_id,username,display_name,password_hash) SELECT id,'owner','Owner','fixture' FROM roles WHERE code='admin'")
  const unitId = db.prepare("SELECT id FROM units WHERE code='pcs'").get().id
  const variant = {nameAr:null,nameEn:null,unitId,sku:'',barcode:null,costMinor:500,priceMinor:1000,lowStockThresholdScaled:2,openingQuantityScaled:10}
  const draft = {nameAr:null,nameEn:'Ring',categoryId:null,kind:'simple',variants:[variant]}
  return {db,draft,variant,create: v => createProductRepository(db,authorize).createProduct(v,1)}
}
test('simple product generates SKU and records opening stock',t=>{
  const {db,draft,create}=fixture(t)
  const r=create(draft); assert.equal(r.ok,true,JSON.stringify(r)); assert.match(r.data.variants[0].sku,/^SKU-/)
  assert.equal(db.prepare('SELECT quantity_scaled FROM inventory_balances').get().quantity_scaled,10)
})
test('variable product rolls back all rows on duplicate barcode',t=>{
  const {db,draft,variant,create}=fixture(t)
  const r=create({...draft,kind:'variable',variants:[{...variant,nameEn:'Gold',barcode:'001'},{...variant,nameEn:'Silver',barcode:'001'}]})
  assert.deepEqual(r,{ok:false,code:'DUPLICATE_BARCODE'})
  for(const table of ['products','product_variants','stock_movements']) assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n,0)
})
test('zero stock and case insensitive SKU uniqueness',t=>{
  const {db,draft,variant,create}=fixture(t)
  assert.equal(create({...draft,variants:[{...variant,sku:'ABC',openingQuantityScaled:0}]}).ok,true)
  assert.deepEqual(create({...draft,variants:[{...variant,sku:'abc'}]}),{ok:false,code:'DUPLICATE_SKU'})
  assert.equal(db.prepare('SELECT count(*) AS n FROM stock_movements').get().n,0)
})
test('denied permission',t=>{const {draft,create}=fixture(t,()=>false);assert.deepEqual(create(draft),{ok:false,code:'FORBIDDEN'})})
test('invalid fractional minor amount',t=>{const {draft,variant,create}=fixture(t);assert.deepEqual(create({...draft,variants:[{...variant,priceMinor:1.5}]}),{ok:false,code:'INVALID_INPUT'})})
test('variable product preserves barcode zeros and fractional scaled stock',t=>{
  const {db,draft,variant,create}=fixture(t)
  const unitId=db.prepare("SELECT id FROM units WHERE code='m'").get().id
  const r=create({...draft,kind:'variable',variants:[{...variant,nameEn:'Gold',barcode:'001',unitId,openingQuantityScaled:1250},{...variant,nameEn:'Silver',barcode:'002'}]})
  assert.equal(r.ok,true,JSON.stringify(r)); assert.equal(r.data.variants[0].barcode,'001'); assert.equal(db.prepare('SELECT quantity_scaled FROM inventory_balances WHERE variant_id=?').get(r.data.variants[0].id).quantity_scaled,1250)
})
test('inactive unit and invalid simple shape are rejected',t=>{
  const {db,draft,variant,create}=fixture(t)
  assert.deepEqual(create({...draft,variants:[{...variant,nameEn:'Gold'}]}),{ok:false,code:'INVALID_INPUT'})
  db.prepare('UPDATE units SET is_active=0 WHERE id=?').run(variant.unitId)
  assert.deepEqual(create(draft),{ok:false,code:'INACTIVE'})
})
test('caller transaction is preserved',t=>{
  const {db,draft,create}=fixture(t);db.exec('BEGIN');assert.deepEqual(create(draft),{ok:false,code:'BUSY'});assert.equal(db.isTransaction,true);db.exec('ROLLBACK')
})
