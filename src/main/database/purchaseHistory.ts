import type { PurchaseEvent, PurchaseEventFilter, PurchaseEventKey, PurchaseEventPage } from '../../shared/purchaseReturns'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { isProxy } from 'node:util/types'
import { isUnitPrecision } from '../../shared/unitQuantity.ts'
import { nameKey } from './contactSearch.ts'
import type { PurchaseCursor, PurchaseDetail, PurchaseHistoryFilter, PurchaseHistoryLine,
  PurchaseKey, PurchasePage, PurchasePaymentEntry, PurchasePaymentFilter,
  PurchaseSummary } from '../../shared/purchases'

type Row = Record<string,SQLOutputValue>
export class PurchaseReadError extends Error {
  readonly code: 'INVALID_INPUT'|'NOT_FOUND'|'FAILED'
  constructor(code: PurchaseReadError['code']) { super(code); this.code = code }
}
function valid(value: unknown): asserts value {
  if (!value) throw new PurchaseReadError('INVALID_INPUT')
}
function verify(value: unknown): asserts value {
  if (!value) throw new PurchaseReadError('FAILED')
}
function record(input: unknown, allowed: string[], required: string[] = []) {
  valid(input && typeof input === 'object' && !isProxy(input) && !Array.isArray(input))
  const proto = Object.getPrototypeOf(input)
  valid(proto === Object.prototype || proto === null)
  for (const key of Reflect.ownKeys(input)) {
    const d=Object.getOwnPropertyDescriptor(input,key)
    valid(typeof key==='string' && allowed.includes(key) && d?.enumerable && 'value' in d)
  }
  valid(required.every(key=>Object.hasOwn(input,key)))
}
const positive = (n:unknown): n is number => typeof n==='number' && Number.isSafeInteger(n) && n>0
function amount(n:unknown):number {
  verify(typeof n==='number' && Number.isSafeInteger(n) && n>=0)
  return n
}
function label(v:unknown):v is string {
  return typeof v==='string' && !!v.trim() && !/[\p{Cc}\p{Cs}]/u.test(v)
}
function day(value:unknown):value is string {
  if (typeof value!=='string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const date=new Date(value+'T00:00:00Z')
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0,10)===value
}
function stamp(v:unknown):v is string {
  return typeof v==='string' && day(v.slice(0,10)) &&
    /^\d{4}-\d{2}-\d{2} ([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(v)
}

function bounds(f:PurchaseHistoryFilter|PurchasePaymentFilter, scope:string) {
  const {limit=25,from,to,cursor}=f
  valid(positive(limit) && limit<=100 && (from===undefined || day(from)) &&
    (to===undefined || day(to)) && (!from || !to || from<=to))
  if (cursor!==undefined) {
    record(cursor,['beforeId','scope'],['beforeId','scope'])
    valid(cursor.scope===scope && positive(cursor.beforeId))
  }
  return {limit,scope,before:cursor?.beforeId,from,to}
}
function page<T>(items:T[],{limit,scope}:ReturnType<typeof bounds>,id:(item:T)=>number):PurchasePage<T> {
  const more=items.length>limit
  const nextCursor:PurchaseCursor|null=more ? {beforeId:id(items[limit-1]),scope} : null
  return {items:items.slice(0,limit),more,nextCursor}
}

const header=`SELECT p.*,s.id live_supplier,u.id employee,b.net_minor,b.paid_minor,b.balance_minor
  FROM purchases p LEFT JOIN suppliers s ON s.id=p.supplier_id
  LEFT JOIN users u ON u.id=p.user_id
  LEFT JOIN purchase_balances b ON b.purchase_id=p.id AND b.supplier_id=p.supplier_id
    AND b.invoice_no=p.invoice_no`

function find(db:DatabaseSync,key:PurchaseKey):Row {
  record(key,['purchaseId','invoiceNo','supplierId','supplierInvoiceNo'])
  const fields=Object.keys(key).length
  let row
  if ('purchaseId' in key && Object.hasOwn(key,'purchaseId')) {
    valid(fields===1 && positive(key.purchaseId))
    row=db.prepare(header+' WHERE p.id=?').get(key.purchaseId)
  } else if ('invoiceNo' in key && Object.hasOwn(key,'invoiceNo')) {
    valid(fields===1 && label(key.invoiceNo) && key.invoiceNo.length<=232)
    row=db.prepare(header+' WHERE p.invoice_no=?').get(key.invoiceNo)
  } else {
    valid('supplierId' in key && 'supplierInvoiceNo' in key && fields===2 &&
      positive(key.supplierId) && label(key.supplierInvoiceNo) && key.supplierInvoiceNo.length<=200)
    row=db.prepare(header+' WHERE p.supplier_id=? AND p.supplier_invoice_no=?')
      .get(key.supplierId,key.supplierInvoiceNo)
  }
  if (!row) throw new PurchaseReadError('NOT_FOUND')
  return row
}

// Check cumulative half-up allocations using the same rule as migration 007.
function portion(value:number,qty:number,whole:number) {
  return Number((BigInt(value)*BigInt(qty)+BigInt(whole)/2n)/BigInt(whole))
}
function payment(row:Row):PurchasePaymentEntry {
  const {id,purchase_id:purchaseId,user_id:employeeId,method,direction,amount_minor:amountMinor,
    reference,created_at:createdAt}=row
  verify(positive(id) && positive(purchaseId) && positive(employeeId) && row.employee===employeeId &&
    (method==='cash'||method==='card'||method==='transfer'||method==='wallet') &&
    (direction==='payment'||direction==='refund') && positive(amountMinor) &&
    (reference===null||label(reference)) && stamp(createdAt))
  return {id,purchaseId,employeeId,method,direction,amountMinor,reference,createdAt}
}

// Reuse prepared statements across the page. Never join payment rows to item rows.
function reader(db:DatabaseSync) {
  const lines=db.prepare(`SELECT i.*,m.variant_id moved,m.movement_type kind,m.quantity_change_scaled qty,
    m.user_id actor,u.decimal_places places
    FROM purchase_items i LEFT JOIN stock_movements m ON m.id=i.movement_id
    LEFT JOIN product_variants v ON v.id=i.variant_id LEFT JOIN units u ON u.id=v.unit_id
    WHERE i.purchase_id=? ORDER BY i.id`)
  // A corrupt return attached to another header would otherwise be invisible here.
  const invalid = db.prepare(`SELECT 1 FROM purchase_items i
    JOIN purchase_items r ON r.original_item_id=i.id
    LEFT JOIN stock_movements m ON m.id=r.movement_id
    LEFT JOIN users u ON u.id=m.user_id
    WHERE i.purchase_id=? AND (r.purchase_id<>i.purchase_id OR u.id IS NULL) LIMIT 1`)
  const entries=db.prepare(`SELECT f.*,u.id employee FROM supplier_payments f
    LEFT JOIN users u ON u.id=f.user_id WHERE f.purchase_id=? ORDER BY f.id DESC`)
  return (h:Row,collect?:(p:PurchasePaymentEntry)=>void):PurchaseDetail=>{
    const {id:purchaseId,supplier_id:supplierId,supplier_name:supplierName,supplier_invoice_no:supplierInvoiceNo,
      invoice_no:invoiceNo,created_at:createdAt,user_id:employeeId}=h
    verify(positive(purchaseId) && positive(supplierId) && h.live_supplier===supplierId &&
      positive(employeeId) && employeeId===h.employee && label(invoiceNo) && label(supplierName) &&
      (supplierInvoiceNo===null || label(supplierInvoiceNo)) && stamp(createdAt))
    verify(!invalid.get(purchaseId))
    let grossMinor=0,discountMinor=0,returnedMinor=0,returnCount=0
    const originals=new Map<number,PurchaseHistoryLine>()
    for (const r of lines.iterate(purchaseId)) {
      const {id:itemId,variant_id:variantId,movement_id:movementId,original_item_id:original,
        sku,item_name:itemName,unit_code:unitCode,quantity_scaled:quantityScaled,places}=r
      verify(positive(itemId) && positive(variantId) && positive(movementId) && positive(quantityScaled) &&
        label(sku) && label(itemName) && label(unitCode) && isUnitPrecision(places) &&
        r.moved===variantId && positive(r.actor) && stamp(r.created_at))
      const cost=amount(r.unit_cost_minor),gross=amount(r.gross_minor)
      const discount=amount(r.discount_minor),net=amount(r.total_minor)
      verify(gross-discount===net)
      if (original===null) {
        verify(r.kind==='purchase' && r.qty===quantityScaled && r.actor===employeeId &&
          gross===portion(cost,quantityScaled,10**places))
        grossMinor=amount(grossMinor+gross)
        discountMinor=amount(discountMinor+discount)
        originals.set(itemId,{itemId,variantId,movementId,sku,itemName,unitCode,decimalPlaces:places,
          quantityScaled,unitCostMinor:cost,grossMinor:gross,discountMinor:discount,totalMinor:net,
          returnedQuantityScaled:0,remainingQuantityScaled:quantityScaled,returnedMinor:0})
      } else {
        verify(positive(original))
        const o=originals.get(original)
        verify(o && r.kind==='supplier_return' && r.qty===-quantityScaled && o.variantId===variantId &&
          o.unitCostMinor===cost && o.sku===sku && o.itemName===itemName && o.unitCode===unitCode &&
          quantityScaled<=o.remainingQuantityScaled)
        const before=o.returnedQuantityScaled,after=before+quantityScaled
        verify(portion(o.discountMinor,after,o.quantityScaled)-portion(o.discountMinor,before,o.quantityScaled)===discount &&
          portion(o.totalMinor,after,o.quantityScaled)-o.returnedMinor===net)
        o.returnedQuantityScaled=after
        o.remainingQuantityScaled-=quantityScaled
        o.returnedMinor=amount(o.returnedMinor+net)
        returnedMinor=amount(returnedMinor+net)
        returnCount++
      }
    }
    verify(originals.size>0)
    let sentMinor=0,refundedMinor=0,paymentCount=0,refundCount=0
    for (const row of entries.iterate(purchaseId)) {
      const p=payment(row)
      if (p.direction==='payment') { sentMinor=amount(sentMinor+p.amountMinor); paymentCount++ }
      else { refundedMinor=amount(refundedMinor+p.amountMinor); refundCount++ }
      collect?.(p)
    }
    const purchasedMinor=amount(grossMinor-discountMinor)
    const netMinor=amount(purchasedMinor-returnedMinor),paidMinor=amount(sentMinor-refundedMinor)
    const balanceMinor=netMinor-paidMinor
    verify(refundedMinor<=returnedMinor && (refundedMinor===0 || balanceMinor<=0))
    verify(sentMinor<=purchasedMinor && netMinor===h.net_minor && paidMinor===h.paid_minor &&
      balanceMinor===h.balance_minor)
    return {purchaseId,invoiceNo,supplierId,supplierName,supplierInvoiceNo,employeeId,createdAt,
      grossMinor,discountMinor,purchasedMinor,returnedMinor,netMinor,sentMinor,refundedMinor,paidMinor,
      balanceMinor,returnCount,paymentCount,refundCount,lines:[...originals.values()]}
  }
}

export function readPurchase(db:DatabaseSync,key:PurchaseKey) {
  return reader(db)(find(db,key))
}

const registered=new WeakSet<DatabaseSync>()
export function readPurchaseHistory(db:DatabaseSync,input:PurchaseHistoryFilter, invoiceOnly=false) {
  if (invoiceOnly) record(input,['supplierId','search','limit','cursor'],['search'])
  else record(input,['supplierId','search','balance','from','to','limit','cursor'])
  const f=Object.assign(Object.create(null) as PurchaseHistoryFilter,input)
  const {supplierId,search,balance,from,to}=f
  valid(supplierId===undefined || positive(supplierId))
  if (invoiceOnly) valid(search!==undefined)
  valid(search===undefined || (label(search) && search.length<=240 && [...search].length<=120 && nameKey(search)))
  valid(balance===undefined || ['outstanding','settled','refundDue','open'].includes(balance))
  const range=bounds(f,JSON.stringify([invoiceOnly?'purchase-return':'purchase',supplierId,search,balance,from,to]))
  const where:string[]=[],args:(number|string)[]=[]
  if (supplierId) { where.push('p.supplier_id=?'); args.push(supplierId) }
  if (range.before) { where.push('p.id<?'); args.push(range.before) }
  if (from) { where.push('p.created_at>=?'); args.push(from+' 00:00:00') }
  if (to) { where.push('p.created_at<=?'); args.push(to+' 23:59:59') }
  if (search) {
    if (!registered.has(db)) {
      db.function('purchase_search',{directOnly:true,deterministic:true},s=>typeof s==='string'?nameKey(s):'')
      registered.add(db)
    }
    const columns=invoiceOnly ? ['p.invoice_no','p.supplier_invoice_no']
      : ['p.supplier_name','s.name','p.invoice_no','p.supplier_invoice_no']
    where.push('('+columns
      .map(column=>'instr(purchase_search('+column+'),?)>0').join(' OR ')+')')
    args.push(...Array(columns.length).fill(nameKey(search)))
  }
  if (balance) {
    const comparison={outstanding:'>0',settled:'=0',refundDue:'<0',open:'<>0'}[balance]
    // A broken view must not silently hide an invoice in the wrong balance bucket.
    where.push(`(b.balance_minor IS NULL OR b.balance_minor<>b.net_minor-b.paid_minor
      OR b.balance_minor${comparison})`)
  }
  const sql=header+(where.length?' WHERE '+where.join(' AND '):'')+' ORDER BY p.id DESC LIMIT ?'
  const read=reader(db)
  const items:PurchaseSummary[]=[]
  for (const row of db.prepare(sql).all(...args,range.limit+1)) {
    const {lines,...summary}=read(row)
    items.push(summary)
  }
  return page(items,range,item=>item.purchaseId)
}

export function readPurchasePayments(db:DatabaseSync,input:PurchasePaymentFilter) {
  record(input,['purchaseId','direction','from','to','limit','cursor'],['purchaseId'])
  const f=Object.assign(Object.create(null) as PurchasePaymentFilter,input)
  const {purchaseId,direction,from,to}=f
  valid(positive(purchaseId) && (direction===undefined || direction==='payment'||direction==='refund'))
  const range=bounds(f,JSON.stringify(['payments',purchaseId,direction,from,to]))
  const items:PurchasePaymentEntry[]=[]
  // Reconcile the entire ledger, retaining only the requested window.
  reader(db)(find(db,{purchaseId}),p=>{
    if (items.length>range.limit || (range.before && p.id>=range.before) ||
        (direction && p.direction!==direction) || (from && p.createdAt.slice(0,10)<from) ||
        (to && p.createdAt.slice(0,10)>to)) return
    items.push(p)
  })
  return page(items,range,p=>p.id)
}

// IDs are local to each ledger. Keep the two event streams disjoint even
// when a split receipt and multiple return lines share the same second.
const eventRows = `WITH events AS (
  SELECT 'return' kind,i.id,i.purchase_id,m.user_id,m.created_at
  FROM purchase_items i LEFT JOIN stock_movements m ON m.id=i.movement_id
  WHERE i.original_item_id IS NOT NULL
  UNION ALL
  SELECT 'refund',id,purchase_id,user_id,created_at FROM supplier_payments WHERE direction='refund'
) SELECT e.*,u.display_name FROM events e
  LEFT JOIN purchases p ON p.id=e.purchase_id LEFT JOIN users u ON u.id=e.user_id`

function eventKind(value:unknown) {
  return value==='return' || value==='refund'
}

function eventReader(db:DatabaseSync) {
  const invoiceHeader=db.prepare(header+' WHERE p.id=?')
  const read=reader(db)
  const invoices=new Map<number,PurchaseDetail>()
  const returned=db.prepare(`SELECT i.*,m.notes FROM purchase_items i
    JOIN stock_movements m ON m.id=i.movement_id WHERE i.id=? AND i.purchase_id=?`)
  const receipt=db.prepare(`SELECT * FROM supplier_payments
    WHERE id=? AND purchase_id=? AND direction='refund'`)
  return (row:Row):PurchaseEvent=>{
    const {kind,id,purchase_id:purchaseId,user_id:employeeId,display_name:employeeName,created_at:createdAt}=row
    verify(positive(id) && positive(purchaseId) && positive(employeeId) &&
      label(employeeName) && stamp(createdAt) && eventKind(kind))
    let invoice=invoices.get(purchaseId)
    if (!invoice) {
      const h=invoiceHeader.get(purchaseId)
      verify(h)
      invoice=read(h)
      invoices.set(purchaseId,invoice)
    }
    const {invoiceNo,supplierInvoiceNo,supplierId,supplierName,returnedMinor,refundedMinor,balanceMinor}=invoice
    const base={id,createdAt,employeeId,employeeName,purchaseId,invoiceNo,supplierInvoiceNo,
      supplierId,supplierName,invoiceReturnedMinor:returnedMinor,invoiceRefundedMinor:refundedMinor,
      invoiceBalanceMinor:balanceMinor,invoicePendingMinor:Math.max(0,-balanceMinor)}
    if (kind==='refund') {
      const entry=receipt.get(id,purchaseId)
      verify(entry)
      const {method,amountMinor,reference}=payment({...entry,employee:employeeId})
      return {...base,kind,method,amountMinor,reference}
    }
    const item=returned.get(id,purchaseId)
    verify(item && positive(item.movement_id) && (item.notes===null || label(item.notes)))
    const source=invoice.lines.find(line=>line.itemId===item.original_item_id)
    verify(source)
    const {itemId,variantId,sku,itemName,unitCode,decimalPlaces,unitCostMinor}=source
    return {...base,kind:'return',originalItemId:itemId,movementId:item.movement_id,reason:item.notes,
      variantId,sku,itemName,unitCode,decimalPlaces,unitCostMinor,quantityScaled:amount(item.quantity_scaled),
      grossMinor:amount(item.gross_minor),discountMinor:amount(item.discount_minor),totalMinor:amount(item.total_minor)}
  }
}

export function readPurchaseEvent(db:DatabaseSync,key:PurchaseEventKey):PurchaseEvent {
  record(key,['kind','id'],['kind','id'])
  valid(eventKind(key.kind) && positive(key.id))
  const row=db.prepare(eventRows+' WHERE e.kind=? AND e.id=?').get(key.kind,key.id)
  if (!row) throw new PurchaseReadError('NOT_FOUND')
  return eventReader(db)(row)
}

export function readPurchaseEvents(db:DatabaseSync,input:PurchaseEventFilter):PurchaseEventPage {
  record(input,['kind','purchaseId','supplierId','employeeId','from','to','limit','cursor'])
  const {kind,purchaseId,supplierId,employeeId,from,to,limit=25,cursor}=
    Object.assign(Object.create(null) as PurchaseEventFilter,input)
  valid(kind===undefined || eventKind(kind))
  valid(positive(limit) && limit<=100 && (from===undefined || day(from)) &&
    (to===undefined || day(to)) && (!from || !to || from<=to))
  const where:string[]=[],args:(string|number)[]=[]
  for (const [field,value] of [['e.purchase_id',purchaseId],['p.supplier_id',supplierId],
    ['e.user_id',employeeId]] as const) {
    if (value!==undefined) {
      valid(positive(value))
      where.push(field+'=?')
      args.push(value)
    }
  }
  const scope=JSON.stringify(['purchase-events',kind,purchaseId,supplierId,employeeId,from,to])
  if (kind) { where.push('e.kind=?'); args.push(kind) }
  if (from) { where.push('e.created_at>=?'); args.push(from+' 00:00:00') }
  if (to) { where.push('e.created_at<=?'); args.push(to+' 23:59:59') }
  if (cursor!==undefined) {
    const keys=['kind','id','createdAt','scope']
    record(cursor,keys,keys)
    valid(cursor.scope===scope && eventKind(cursor.kind) && (!kind || kind===cursor.kind) &&
      positive(cursor.id) && stamp(cursor.createdAt))
    where.push('(e.created_at,e.kind,e.id)<(?,?,?)')
    args.push(cursor.createdAt,cursor.kind,cursor.id)
  }
  const sql=eventRows+(where.length?' WHERE '+where.join(' AND '):'')+
    ' ORDER BY e.created_at DESC,e.kind DESC,e.id DESC LIMIT ?'
  const rows=db.prepare(sql).all(...args,limit+1)
  const more=rows.length>limit
  const items=rows.slice(0,limit).map(eventReader(db))
  const last=items[items.length-1]
  return {items,more,nextCursor:more?{scope,kind:last.kind,id:last.id,createdAt:last.createdAt}:null}
}
