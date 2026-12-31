// Design fixture only. Accepts trusted test objects and a disposable SQLite connection.
import { isDeepStrictEqual } from 'node:util'
import { parseUnitQuantity } from '../../src/shared/unitQuantity.ts'
import { priceResolvedCart } from '../../src/main/database/salesPricing.ts'

function check(value,code='INVALID_INPUT'){
  if(!value) throw Error(code)
}
const natural=n=>Number.isSafeInteger(n)&&n>=0
const positive=n=>natural(n)&&n>0
function text(v){
  return typeof v==='string' && v.trim()===v && v.length>0 && v.length<=100 && !/[\p{Cc}\p{Cf}]/u.test(v)
}
export function resolve(db,source){
  const {mode}=source
  const col={variant:'id',sku:'sku',barcode:'barcode'}
  check(Object.hasOwn(col,mode))
  const value=mode==='variant'?source.variantId:source[mode]
  check(mode==='variant'?positive(value):text(value))
  const r=db.prepare(`SELECT v.id variantId,v.sku,v.cost_minor suggestedCostMinor,
    coalesce(p.name_ar,p.name_en) product, coalesce(v.name_ar,v.name_en) variant,
    u.code unitCode,u.decimal_places decimalPlaces
    FROM product_variants v JOIN products p ON p.id=v.product_id JOIN units u ON u.id=v.unit_id
    LEFT JOIN categories c ON c.id=p.category_id
    WHERE v.${col[mode]}=? AND v.is_active=1 AND p.is_active=1 AND u.is_active=1
    AND (p.category_id IS NULL OR c.is_active=1)`).get(value)
  check(r,'INACTIVE')
  const {product,variant,...selection}=r
  return {...selection,itemName:[product,variant].filter(Boolean).join(' / ')}
}

function calculate(db,draft){
  const {supplierId,supplierInvoiceNo,lines,discountMinor}=draft
  check(positive(supplierId) && (supplierInvoiceNo===null||text(supplierInvoiceNo)))
  check(Array.isArray(lines)&&lines.length>0&&lines.length<=100&&natural(discountMinor))
  const supplier=db.prepare('SELECT name FROM suppliers WHERE id=? AND is_active=1').get(supplierId)
  check(supplier,'INACTIVE')
  const seen=new Set(),items=[]
  const mapped=lines.map(line=>{
    const {variantId,quantity,unitCostMinor,discountMinor}=line
    check(!seen.has(variantId),'DUPLICATE_VARIANT')
    seen.add(variantId)
    const item=resolve(db,{mode:'variant',variantId})
    const quantityScaled=parseUnitQuantity(quantity,item.decimalPlaces)
    check(positive(quantityScaled),'INVALID_QUANTITY')
    check(natural(unitCostMinor)&&natural(discountMinor))
    // Exercise the existing integer rounding/allocation algorithm with purchase costs.
    items.push({variantId,priceMinor:unitCostMinor,sku:item.sku,productName:{nameAr:item.itemName},
      variantName:{},unit:{code:item.unitCode,decimalPlaces:item.decimalPlaces}})
    return {variantId,quantityScaled,expectedPriceMinor:unitCostMinor,discountMinor}
  })
  const priced=priceResolvedCart({cart:{customerId:null,lines:mapped,discountMinor},items})
  check(priced.ok,priced.code)
  const {grossMinor,totalMinor}=priced.data
  return {supplierId,supplierName:supplier.name,supplierInvoiceNo,grossMinor,
    discountMinor:priced.data.discountMinor,totalMinor,
    lines:priced.data.lines.map(({unitPriceMinor,...line},i)=>({...line,
      unitCostMinor:unitPriceMinor,decimalPlaces:items[i].unit.decimalPlaces}))}
}

function number(db){
  const values=Object.fromEntries(db.prepare("SELECT key,value FROM settings WHERE key LIKE 'invoice.%'").all()
    .map(r=>[r.key,r.value]))
  const integer=s=>{
    check(/^[0-9]{1,16}$/.test(s)&&positive(Number(s)),'INVALID_INVOICE_SETTINGS')
    return Number(s)
  }
  const width=integer(values['invoice.number_width']),prefix=values['invoice.purchases_prefix']
  check(text(prefix)&&width<=16,'INVALID_INVOICE_SETTINGS')
  let n=Math.max(integer(values['invoice.start_number']),integer(values['invoice.purchases_next']??'1'))
  for(let i=0;i<1000&&n<Number.MAX_SAFE_INTEGER;i++,n++){
    const no=prefix+String(n).padStart(width,'0')
    if(db.prepare('SELECT 1 FROM purchases WHERE invoice_no=?').get(no))continue
    db.prepare(`INSERT INTO settings(key,value) VALUES('invoice.purchases_next',?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(String(n+1))
    return no
  }
  throw Error('INVALID_INVOICE_SETTINGS')
}

function transaction(db,permissions,write,work){
  const actor=permissions.requirePermission('purchases.manage')
  function authorize(){
    for(const k of ['purchases.manage','suppliers.manage','suppliers.balances','products.cost']){
      check(permissions.requirePermission(k)===actor,'FORBIDDEN')
    }
    check(db.prepare(`SELECT 1 FROM users u JOIN roles r ON r.id=u.role_id
      WHERE u.id=? AND r.code=? AND u.is_active=1 AND u.must_change_password=0`).get(actor.id,actor.role),'FORBIDDEN')
  }
  check(!db.isTransaction,'BUSY')
  db.exec(write?'BEGIN IMMEDIATE':'BEGIN')
  try{
    authorize()
    const result=work(actor.id)
    authorize()
    db.exec('COMMIT')
    return result
  }finally{if(db.isTransaction)db.exec('ROLLBACK')}
}

function settle(db,userId,id,expected,payments){
  const read=()=>db.prepare('SELECT * FROM purchase_balances WHERE purchase_id=?').get(id)
  const initial=read()
  check(initial,'NOT_FOUND')
  check(initial.balance_minor===expected,'STALE_RECORD')
  check(Array.isArray(payments)&&payments.length<=10&&natural(expected),'INVALID_PAYMENT')
  let left=expected
  for(const {method,amountMinor,reference} of payments){
    check(['cash','card','transfer','wallet'].includes(method)&&positive(amountMinor)&&amountMinor<=left&&
      (reference===null||text(reference)),'INVALID_PAYMENT')
    db.prepare(`INSERT INTO supplier_payments(purchase_id,user_id,direction,method,amount_minor,reference)
      VALUES(?,?,'payment',?,?,?)`).run(id,userId,method,amountMinor,reference)
    left-=amountMinor
  }
  const result=read()
  check(result.balance_minor===left&&result.paid_minor===initial.paid_minor+(expected-left)&&
    natural(result.paid_minor),'FAILED')
  return {purchaseId:id,paidMinor:result.paid_minor,balanceMinor:left}
}

export function quote(db,permissions,draft){
  return transaction(db,permissions,false,()=>calculate(db,draft))
}
export function pay(db,permissions,input){
  return transaction(db,permissions,true,user=>{
    check(positive(input.purchaseId)&&positive(input.expectedBalanceMinor)&&input.payments.length,'INVALID_PAYMENT')
    return settle(db,user,input.purchaseId,input.expectedBalanceMinor,input.payments)
  })
}
export function post(db,permissions,{draft,expected,payments}){
  return transaction(db,permissions,true,user=>{
    const q=calculate(db,draft)
    check(isDeepStrictEqual(q,expected),'STALE_RECORD')
    const invoiceNo=number(db)
    check(!db.prepare('SELECT 1 FROM purchases WHERE supplier_id=? AND supplier_invoice_no=?')
      .get(q.supplierId,q.supplierInvoiceNo),'DUPLICATE_INVOICE')
    const id=db.prepare(`INSERT INTO purchases(invoice_no,supplier_id,supplier_name,supplier_invoice_no,user_id)
      VALUES(?,?,?,?,?)`).run(invoiceNo,q.supplierId,q.supplierName,q.supplierInvoiceNo,user).lastInsertRowid
    check(positive(id),'AMOUNT_OVERFLOW')
    const stock=db.prepare('SELECT quantity_scaled n FROM inventory_balances WHERE variant_id=?')
    for(const l of q.lines){
      const after=stock.get(l.variantId).n+l.quantityScaled
      check(natural(after),'AMOUNT_OVERFLOW')
      const movement=db.prepare(`INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled)
        VALUES(?,?,'purchase',?)`).run(l.variantId,user,l.quantityScaled).lastInsertRowid
      db.prepare(`INSERT INTO purchase_items(purchase_id,variant_id,movement_id,sku,item_name,unit_code,
        quantity_scaled,unit_cost_minor,gross_minor,discount_minor) VALUES(?,?,?,?,?,?,?,?,?,?)`)
        .run(id,l.variantId,movement,l.sku,l.itemName,l.unitCode,l.quantityScaled,l.unitCostMinor,l.grossMinor,l.discountMinor)
      check(stock.get(l.variantId).n===after,'FAILED')
    }
    return {...q,invoiceNo,...settle(db,user,id,q.totalMinor,payments)}
  })
}
