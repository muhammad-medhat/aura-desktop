// Design fixtures only. Never run this prototype against an application database.
import { normalizeCustomerPhone } from '../../src/main/database/customerPhone.ts'
export const normalize = normalizeCustomerPhone
const requireValid=(condition,code='INVALID_INPUT')=>{if(!condition) throw Error(code)}
export function write(db,action){
  requireValid(!db.isTransaction,'BUSY')
  db.exec('BEGIN IMMEDIATE')
  try{
    const result=action()
    db.exec('COMMIT')
    return result
  }finally{if(db.isTransaction) db.exec('ROLLBACK')}
}

// Model the future upgrade on disposable test data. Validate all rows before changing any.
export function prototypeUpgrade(db){
  write(db,()=>{
    const seen=new Set()
    const changes=[]
    for(const r of db.prepare('SELECT id,phone,instr(phone,char(0)) nul FROM suppliers WHERE phone IS NOT NULL').all()){
      const value=normalize(r.phone)
      requireValid(!r.nul && value!==undefined,'INVALID_PHONE')
      requireValid(value===null || !seen.has(value),'DUPLICATE_PHONE')
      if(value!==null) seen.add(value)
      changes.push([value,r.id])
    }
    for(const args of changes) db.prepare('UPDATE suppliers SET phone=? WHERE id=?').run(...args)
    db.exec(`CREATE UNIQUE INDEX supplier_phone_present ON suppliers(phone) WHERE phone IS NOT NULL;
      CREATE TRIGGER reject_unsettled BEFORE UPDATE OF is_active ON suppliers
        WHEN OLD.is_active=1 AND NEW.is_active=0 AND EXISTS(
          SELECT 1 FROM purchase_balances WHERE supplier_id=OLD.id AND balance_minor<>0)
        BEGIN SELECT RAISE(ABORT,'UNSETTLED_INVOICES'); END;
      CREATE TRIGGER active_supplier BEFORE INSERT ON purchases
        WHEN NOT EXISTS(SELECT 1 FROM suppliers WHERE id=NEW.supplier_id AND is_active=1)
        BEGIN SELECT RAISE(ABORT,'INACTIVE'); END;`)
    for(const event of ['INSERT','UPDATE OF phone']){
      db.exec(`CREATE TRIGGER canonical_supplier_${event.split(' ')[0]} BEFORE ${event} ON suppliers
        WHEN NEW.phone IS NOT NULL AND NOT (instr(NEW.phone,char(0))=0 AND (
          (length(NEW.phone) BETWEEN 7 AND 15 AND NEW.phone NOT GLOB '*[^0-9]*'
            AND substr(NEW.phone,1,2)<>'00') OR
          (length(NEW.phone) BETWEEN 8 AND 16 AND NEW.phone GLOB '+[1-9]*'
            AND substr(NEW.phone,2) NOT GLOB '*[^0-9]*')))
        BEGIN SELECT RAISE(ABORT,'INVALID_PHONE'); END;`)
    }
  })
}
export function register(db,name,raw=null){
  const phone=normalize(raw)
  requireValid(phone!==undefined,'INVALID_PHONE')
  requireValid(typeof name==='string' && name.trim() && [...name.trim()].length<=150 && !/\p{C}/u.test(name))
  return write(db,()=>{
    requireValid(!db.prepare('SELECT 1 FROM suppliers WHERE phone=?').get(phone),'DUPLICATE_PHONE')
    return db.prepare('INSERT INTO suppliers(name,phone) VALUES(?,?)').run(name.trim(),phone).lastInsertRowid
  })
}
const nameKey=s=>s.normalize('NFC').replace(/[ـ\u064b-\u0652]/gu,'').trim().replace(/\s+/gu,' ').toLowerCase()
export function search(db,text,active=null){
  const key=nameKey(text)
  requireValid(key)
  const raw=text.trim().replace(/[٠-٩۰-۹]/g,d=>String(d.charCodeAt(0)&15))
  const phone=/^\+?[0-9]+(?:[ -][0-9]+)*$/.test(raw)?raw.replace(/[ -]/g,'').replace(/^00(?=[1-9])/,'+'):''
  return db.prepare('SELECT id,name,phone FROM suppliers WHERE ? IS NULL OR is_active=? ORDER BY id')
    .all(active,active).filter(r=>nameKey(r.name).includes(key)||(phone && r.phone?.includes(phone))).map(r=>r.id)
}
export function balance(db,id){
  const row=db.prepare(`SELECT s.balance_minor net,coalesce(sum(max(b.balance_minor,0)),0) owed,
    coalesce(sum(max(-b.balance_minor,0)),0) due FROM supplier_balances s
    LEFT JOIN purchase_balances b ON b.supplier_id=s.supplier_id WHERE s.supplier_id=? GROUP BY s.supplier_id`).get(id)
  requireValid(row && Object.values(row).every(Number.isSafeInteger) && row.net===row.owed-row.due,'FAILED')
  return {...row}
}
export function history(db,id,before=null,limit=25){
  requireValid(Number.isSafeInteger(limit) && limit>0 && limit<=100)
  const rows=db.prepare(`SELECT p.id,p.invoice_no,p.supplier_name,p.supplier_invoice_no,
    b.net_minor,b.paid_minor,b.balance_minor FROM purchases p
    JOIN purchase_balances b ON b.purchase_id=p.id WHERE p.supplier_id=? AND (? IS NULL OR p.id<?)
    ORDER BY p.id DESC LIMIT ?`).all(id,before,before,limit+1)
  return {items:rows.slice(0,limit),more:rows.length>limit}
}
