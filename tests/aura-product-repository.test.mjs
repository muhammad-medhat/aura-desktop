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

test('list search matches names, variant names, SKU and barcode literally',t=>{
  const {db,draft,variant,create}=fixture(t)
  assert.equal(create({...draft,nameAr:'خاتم',kind:'variable',variants:[{...variant,nameEn:'Gold',sku:'ABC-1',barcode:'00123'},{...variant,nameEn:'Silver',sku:'ABC-2'}]}).ok,true)
  const repo=createProductRepository(db,()=>true)
  for(const search of ['خاتم','ring','gold','abc','00123']) assert.equal(repo.listProducts({search}).data.items.length,1)
  for(const search of ['%','_','\' OR 1=1 --']) assert.equal(repo.listProducts({search}).data.items.length,0)
})
test('category and activation filters and stable pagination',t=>{
  const {db,draft,create}=fixture(t)
  const categoryId=Number(db.prepare("INSERT INTO categories(name_en) VALUES('Jewelry')").run().lastInsertRowid)
  const a=create({...draft,categoryId}).data.id
  const b=create(draft).data.id
  db.prepare('UPDATE products SET is_active=0 WHERE id=?').run(b)
  const repo=createProductRepository(db,()=>true)
  assert.deepEqual(repo.listProducts({limit:1}).data,{items:[repo.getProduct(a).data].map(({variants,...p})=>p),more:true})
  assert.equal(repo.listProducts({limit:1,offset:1}).data.items[0].id,b)
  assert.equal(repo.listProducts({categoryId:null,active:false}).data.items[0].id,b)
  assert.equal(repo.listProducts({categoryId,active:true}).data.items[0].id,a)
  assert.equal(repo.listProducts({offset:2}).data.more,false)
})
test('detail preserves variant ordering and inactive variants',t=>{
  const {db,draft,variant,create}=fixture(t)
  const p=create({...draft,kind:'variable',variants:[{...variant,nameEn:'Gold'},{...variant,nameEn:'Silver'}]}).data
  const repo=createProductRepository(db,()=>true)
  assert.deepEqual(repo.getProduct(p.id).data,p)
  db.prepare('UPDATE product_variants SET is_active=0 WHERE id=?').run(p.variants[1].id)
  assert.equal(repo.getProduct(p.id).data.variants[1].active,false)
  assert.equal(repo.getVariant(p.variants[1].id).data.active,false)
})
test('inventory balance uses ledger, fractional precision and threshold',t=>{
  const {db,draft,variant,create}=fixture(t)
  const unitId=db.prepare("SELECT id FROM units WHERE code='m'").get().id
  const v=create({...draft,variants:[{...variant,unitId,openingQuantityScaled:1250,lowStockThresholdScaled:500}]}).data.variants[0]
  const repo=createProductRepository(db,()=>true)
  assert.deepEqual(repo.getInventoryBalance(v.id).data,{variantId:v.id,sku:v.sku,unitCode:'m',decimalPlaces:3,quantityScaled:1250,lowStockThresholdScaled:500,isLowStock:false})
  db.prepare("INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled) VALUES(?,1,'sale',-750)").run(v.id)
  assert.equal(repo.getInventoryBalance(v.id).data.quantityScaled,500)
  assert.equal(repo.getInventoryBalance(v.id).data.isLowStock,true)
})
test('read validation and missing records',t=>{
  const {db}=fixture(t); const repo=createProductRepository(db,()=>true)
  for(const f of [null,[],{limit:101},{offset:-1},{active:1},{categoryId:0},{search:12},{extra:true}]) assert.deepEqual(repo.listProducts(f),{ok:false,code:'INVALID_INPUT'})
  for(const method of [repo.getProduct,repo.getVariant,repo.getInventoryBalance]) {
    assert.deepEqual(method(0),{ok:false,code:'INVALID_INPUT'})
    assert.deepEqual(method(999),{ok:false,code:'NOT_FOUND'})
  }
})
test('zero stock is returned and read preserves caller transaction',t=>{
  const {db,draft,variant,create}=fixture(t)
  const v=create({...draft,variants:[{...variant,openingQuantityScaled:0}]}).data.variants[0]
  const repo=createProductRepository(db,()=>true)
  db.exec('BEGIN'); assert.equal(repo.getInventoryBalance(v.id).data.quantityScaled,0); assert.equal(db.isTransaction,true); db.exec('ROLLBACK')
})

function editDraft(p) {
  return {nameAr:p.nameAr,nameEn:p.nameEn,categoryId:p.categoryId,kind:'simple',variants:p.variants.map(({id,nameAr,nameEn,sku,barcode,costMinor,priceMinor,lowStockThresholdScaled})=>({id,nameAr,nameEn,sku,barcode,costMinor,priceMinor,lowStockThresholdScaled}))}
}
test('edit price and SKU preserves stock and rejects stale snapshot',t=>{
  const {db,draft,create}=fixture(t); const p=create(draft).data; const repo=createProductRepository(db,()=>true)
  const values=editDraft(p); values.variants[0].priceMinor=2000; values.variants[0].sku='NEW'
  const r=repo.saveProduct({mode:'edit',expected:p,values},1); assert.equal(r.ok,true,JSON.stringify(r)); assert.equal(r.data.variants[0].priceMinor,2000)
  assert.equal(repo.getInventoryBalance(p.variants[0].id).data.quantityScaled,10)
  assert.deepEqual(repo.saveProduct({mode:'edit',expected:p,values},1),{ok:false,code:'STALE_RECORD'})
})
test('convert simple to variable and add opening stock',t=>{
  const {db,draft,variant,create}=fixture(t); const p=create(draft).data; const repo=createProductRepository(db,()=>true)
  const values=editDraft(p); values.kind='variable'; values.variants[0].nameEn='Gold'; values.variants.push({...variant,nameEn:'Silver',openingQuantityScaled:4})
  const r=repo.saveProduct({mode:'edit',expected:p,values},1); assert.equal(r.ok,true,JSON.stringify(r)); assert.equal(r.data.variants.length,2); assert.equal(repo.getInventoryBalance(r.data.variants[1].id).data.quantityScaled,4)
})
test('duplicate identifier rolls back product edit',t=>{
  const {db,draft,variant,create}=fixture(t); const p=create(draft).data; create({...draft,variants:[{...variant,sku:'OTHER',barcode:'001'}]}); const repo=createProductRepository(db,()=>true)
  const values=editDraft(p); values.nameEn='Changed'; values.variants[0].sku='other'; assert.deepEqual(repo.saveProduct({mode:'edit',expected:p,values},1),{ok:false,code:'DUPLICATE_SKU'}); values.variants[0].sku='NEW'; values.variants[0].barcode='001'; assert.deepEqual(repo.saveProduct({mode:'edit',expected:p,values},1),{ok:false,code:'DUPLICATE_BARCODE'}); assert.deepEqual(repo.getProduct(p.id).data,p)
})
test('edit rejects unit changes and unauthorized writes',t=>{
  const {db,draft,create}=fixture(t); const p=create(draft).data; const values=editDraft(p); values.variants[0].unitId=1
  assert.deepEqual(createProductRepository(db,()=>true).saveProduct({mode:'edit',expected:p,values},1),{ok:false,code:'INVALID_INPUT'}); assert.deepEqual(createProductRepository(db,()=>false).saveProduct({mode:'edit',expected:p,values},1),{ok:false,code:'FORBIDDEN'})
})

test('product archive blocks nonzero stock then preserves ledger and restores identity',t=>{
  const {db,draft,create}=fixture(t); const p=create(draft).data; const repo=createProductRepository(db,()=>true); const v=p.variants[0]
  assert.deepEqual(repo.setProductActive({id:p.id,active:false},1),{ok:false,code:'NONZERO_STOCK'})
  db.prepare("INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled,notes) VALUES(?,1,'adjustment',-10,'test')").run(v.id)
  const history=db.prepare('SELECT * FROM stock_movements').all()
  const r=repo.setProductActive({id:p.id,active:false},1); assert.equal(r.ok,true); assert.equal(r.data.active,false); assert.equal(r.data.variants[0].active,false)
  assert.deepEqual(repo.setVariantActive({id:v.id,active:true},1),{ok:false,code:'INACTIVE'})
  assert.deepEqual(repo.setProductActive({id:p.id,active:true},1).data,p)
  assert.deepEqual(db.prepare('SELECT * FROM stock_movements').all(),history)
})
test('variant archive protects stock and last active variant',t=>{
  const {db,draft,variant,create}=fixture(t); const p=create({...draft,kind:'variable',variants:[{...variant,nameEn:'Gold',openingQuantityScaled:0},{...variant,nameEn:'Silver'}]}).data; const repo=createProductRepository(db,()=>true); const [a,b]=p.variants
  assert.deepEqual(repo.setVariantActive({id:b.id,active:false},1),{ok:false,code:'NONZERO_STOCK'})
  assert.equal(repo.setVariantActive({id:a.id,active:false},1).ok,true)
  assert.equal(repo.setProductActive({id:p.id,active:true},1).data.variants[0].active,false)
  db.prepare("INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled,notes) VALUES(?,1,'adjustment',-10,'test')").run(b.id)
  assert.deepEqual(repo.setVariantActive({id:b.id,active:false},1),{ok:false,code:'IN_USE'})
  assert.equal(repo.setVariantActive({id:a.id,active:true},1).ok,true)
})
test('reactivation validates category and units atomically',t=>{
  const {db,draft,variant,create}=fixture(t); const categoryId=Number(db.prepare("INSERT INTO categories(name_en) VALUES('Jewelry')").run().lastInsertRowid); const p=create({...draft,categoryId,variants:[{...variant,openingQuantityScaled:0}]}).data; const repo=createProductRepository(db,()=>true)
  assert.equal(repo.setProductActive({id:p.id,active:false},1).ok,true)
  db.prepare('UPDATE categories SET is_active=0 WHERE id=?').run(categoryId)
  assert.deepEqual(repo.setProductActive({id:p.id,active:true},1),{ok:false,code:'INACTIVE'})
  db.prepare('UPDATE categories SET is_active=1 WHERE id=?').run(categoryId); db.prepare('UPDATE units SET is_active=0 WHERE id=?').run(variant.unitId)
  assert.deepEqual(repo.setProductActive({id:p.id,active:true},1),{ok:false,code:'INACTIVE'}); assert.equal(repo.getProduct(p.id).data.active,false)
  db.prepare('UPDATE units SET is_active=1 WHERE id=?').run(variant.unitId); assert.equal(repo.setProductActive({id:p.id,active:true},1).ok,true)
})
test('activation validates permission, inputs and caller transaction',t=>{
  const {db,draft,create}=fixture(t); const p=create(draft).data; const repo=createProductRepository(db,()=>true)
  assert.deepEqual(createProductRepository(db,()=>false).setProductActive({id:p.id,active:false},1),{ok:false,code:'FORBIDDEN'})
  assert.deepEqual(repo.setProductActive({id:p.id,active:0},1),{ok:false,code:'INVALID_INPUT'})
  assert.deepEqual(repo.setVariantActive({id:999,active:false},1),{ok:false,code:'NOT_FOUND'})
  db.exec('BEGIN'); assert.deepEqual(repo.setProductActive({id:p.id,active:false},1),{ok:false,code:'BUSY'}); assert.equal(db.isTransaction,true); db.exec('ROLLBACK')
})
