// Executable SQL design checks. Uses temporary databases and the actual migrations.
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runMigrations } from '../../src/main/database/migrate.ts'
import { parseUnitQuantity, formatUnitQuantity } from '../../src/shared/unitQuantity.ts'

const balanceSql = `SELECT b.quantity_scaled AS qty, b.is_low_stock AS low,
  (SELECT max(id) FROM stock_movements WHERE variant_id=b.variant_id) AS latest
  FROM inventory_balances b WHERE b.variant_id=?`
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(),'aura-inventory-design-'))
  const file = join(dir,'shop.db')
  const db = new DatabaseSync(file)
  const peer = new DatabaseSync(file)
  t.after(() => {
    for (const connection of [peer,db]) connection.close()
    rmSync(dir,{recursive:true,force:true,maxRetries:4})
  })
  db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON')
  peer.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=0')
  runMigrations(db)
  db.exec(`INSERT INTO users(id,role_id,username,display_name,password_hash)
      SELECT 1,id,'owner','Owner','test' FROM roles WHERE code='admin';
    INSERT INTO products(id,name_en) VALUES(1,'Cord'),(2,'Ring');
    INSERT INTO product_variants(id,product_id,unit_id,sku,cost_minor,price_minor,low_stock_threshold_scaled)
      SELECT 1,1,id,'CORD',500,800,500 FROM units WHERE code='m';
    INSERT INTO product_variants(id,product_id,unit_id,sku,cost_minor,price_minor)
      SELECT 2,2,id,'RING',500,800 FROM units WHERE code='pcs';`)
  const append = (kind,delta,notes=null,id=1) => db.prepare(`INSERT INTO stock_movements
    (variant_id,user_id,movement_type,quantity_change_scaled,notes) VALUES(?,1,?,?,?)`)
    .run(id,kind,delta,notes).lastInsertRowid
  const balance = (connection=db) => ({...connection.prepare(balanceSql).get(1)})
  return { db,peer,append,balance }
}

test('zero, opening, manual receipt, damage and threshold equality',t => {
  const {append,balance} = fixture(t)
  assert.deepEqual(balance(),{qty:0,low:1,latest:null})
  append('opening',parseUnitQuantity('١٫٢٥٠',3))
  append('adjustment',250,'Manual receipt')
  assert.equal(balance().qty,1500)
  assert.equal(balance().low,0)
  const latest = append('damage',-1000,'Frayed cord')
  assert.deepEqual(balance(),{qty:500,low:1,latest})
  assert.equal(formatUnitQuantity(balance().qty,3),'0.500')
  assert.throws(()=>append('damage',-501,'Too much'),/Insufficient stock/)
  assert.equal(balance().latest,latest)
})

test('fractional pieces and excess precision are rejected before binding',() => {
  assert.equal(parseUnitQuantity('1.5',0),null)
  assert.equal(parseUnitQuantity('1.0001',3),null)
  assert.equal(parseUnitQuantity('9007199254740992',0),null)
  assert.equal(parseUnitQuantity('۰٫۰۰۱',3),1)
})

test('history cursor excludes newer rows and other variants, ledger stays immutable',t => {
  const {db,append} = fixture(t)
  const first = append('opening',1000)
  append('opening',2,null,2)
  const second = append('adjustment',10,'Receipt')
  append('damage',-5,'Cut')
  const page = db.prepare(`SELECT id FROM stock_movements WHERE variant_id=1
    AND (? IS NULL OR id < ?) ORDER BY id DESC LIMIT 2`)
  const cursor = page.all(null,null)[1].id
  assert.equal(cursor,second)
  append('adjustment',1,'Count')
  assert.deepEqual(page.all(cursor,cursor).map(r=>r.id),[first])
  assert.throws(()=>append('opening',1),/first movement/)
  assert.throws(()=>db.exec('DELETE FROM stock_movements'),/correction/)
  assert.throws(()=>db.exec("UPDATE stock_movements SET notes='changed'"),/correction/)
  assert.throws(()=>append('adjustment',1,' '),/CHECK/)
})

test('count token detects offsetting movements and corrections use signed differences',t => {
  const {db,append,balance} = fixture(t)
  function reconcile(count,expected) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const {qty,latest} = balance()
      if (latest !== expected) throw Error('STALE_STOCK')
      if (count === qty) throw Error('NO_CHANGE')
      append('adjustment',count-qty,'Physical count')
      db.exec('COMMIT')
    } finally { if (db.isTransaction) db.exec('ROLLBACK') }
  }
  const token = append('opening',100)
  append('damage',-10,'Cut')
  append('adjustment',10,'Received')
  assert.throws(()=>reconcile(90,token),/STALE_STOCK/)
  assert.throws(()=>reconcile(100,balance().latest),/NO_CHANGE/)
  reconcile(120,balance().latest)
  reconcile(0,balance().latest)
  assert.equal(balance().qty,0)
  assert.deepEqual(db.prepare('SELECT quantity_change_scaled d FROM stock_movements ORDER BY id DESC LIMIT 2')
    .all().map(r=>r.d),[-120,20])
  assert.throws(()=>append('opening',1),/first movement/)
})

test('two connections isolate uncommitted changes and rollback removes partial writes',t => {
  const {db,peer,append,balance} = fixture(t)
  append('opening',1000)
  const before = balance()
  db.exec('BEGIN IMMEDIATE')
  try {
    append('adjustment',100,'Received')
    assert.equal(balance().qty,1100)
    assert.deepEqual(balance(peer),before)
    assert.throws(()=>peer.exec('BEGIN IMMEDIATE'),e=>(e.errcode & 255)===5)
    assert.throws(()=>append('damage',-1101,'Invalid'),/Insufficient stock/)
  } finally { db.exec('ROLLBACK') }
  assert.deepEqual(balance(peer),before)
  peer.exec('BEGIN IMMEDIATE; COMMIT')
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[])
})
