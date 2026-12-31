import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { createCustomerReads } from './customerReads.ts'
import { isProxy } from 'node:util/types'
import type { PermissionService } from '../services/permissionService'
import type { InvoiceKey, PostRefund, Refund, PostReturn, PostedAdjustment, ReturnQuote, ReturnRequest, ReturnError, ReturnInvoice, ReturnResult, ReturnableLine } from '../../shared/returns'

class Invalid extends Error {
  readonly code: ReturnError
  constructor(code: ReturnError) { super(code); this.code = code }
}
function check(value: unknown, code: ReturnError = 'FAILED'): asserts value {
  if (!value) throw new Invalid(code)
}
function integer(value: unknown, min = 0): number {
  check(typeof value === 'number' && value >= min)
  check(Number.isSafeInteger(value),'AMOUNT_OVERFLOW')
  return value
}
function label(value: unknown): string {
  check(typeof value === 'string' && value.trim().length > 0 && !value.includes('\0'))
  return value
}
function lookup(key: InvoiceKey) {
  check(key && typeof key === 'object' && !isProxy(key) && !Array.isArray(key),'INVALID_INPUT')
  const proto = Object.getPrototypeOf(key)
  const keys = Reflect.ownKeys(key)
  check((proto === Object.prototype || proto === null) && keys.length === 1,'INVALID_INPUT')
  const d = Object.getOwnPropertyDescriptor(key,keys[0])
  check(d?.enumerable && 'value' in d,'INVALID_INPUT')
  if (keys[0] === 'saleId') {
    check(Number.isSafeInteger(d.value) && d.value > 0,'INVALID_INPUT')
    return {sql:'id=?',value:d.value as number}
  }
  check(keys[0] === 'invoiceNo' && typeof d.value === 'string' && d.value.trim() &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(d.value),'INVALID_INPUT')
  return {sql:'invoice_no=? COLLATE NOCASE',value:d.value.trim() as string}
}

type Row = Record<string,SQLOutputValue>
const max64 = 9223372036854775807n

// Rebuild each line in append order. Never join payments to item rows.
function reconstruct(db: DatabaseSync, saleId: number, invoiceNo: string, owner: number, customerId: number | null): ReturnInvoice {
  const originals = new Map<number,{line:ReturnableLine; source:Row}>()
  let lastItemId = 0, lastPaymentId = 0, sold = 0, paidMinor = 0, grossSum = 0
  const items = db.prepare(`SELECT i.*,u.decimal_places,m.variant_id AS moved,m.movement_type,
      m.quantity_change_scaled,m.user_id AS employee,
      instr(i.sku,char(0))+instr(i.item_name,char(0))+instr(i.unit_code,char(0)) AS nul
    FROM sale_items i LEFT JOIN stock_movements m ON m.id=i.movement_id
    LEFT JOIN product_variants v ON v.id=i.variant_id LEFT JOIN units u ON u.id=v.unit_id
    WHERE i.sale_id=? ORDER BY i.id`)
  for (const r of items.iterate(saleId)) {
    lastItemId = integer(r.id,1)
    const qty = integer(r.quantity_scaled,1)
    const discount = integer(r.discount_minor)
    const total = integer(r.total_minor)
    const gross = integer(r.gross_minor)
    const price = integer(r.unit_price_minor)
    integer(r.unit_cost_minor)
    integer(r.employee,1)
    const places = integer(r.decimal_places)
    check(places <= 3 && integer(r.variant_id,1) === r.moved && gross-discount === total && r.nul === 0)
    if (r.original_item_id === null) {
      check(r.movement_type === 'sale' && r.quantity_change_scaled === -qty && r.employee === owner)
      const scale = 10n ** BigInt(places)
      const numerator = BigInt(price)*BigInt(qty)+scale/2n
      check(numerator <= max64 && BigInt(gross)*BigInt(qty)+BigInt(qty)/2n <= max64,'AMOUNT_OVERFLOW')
      check(numerator/scale === BigInt(gross))
      grossSum = integer(grossSum+gross)
      sold = integer(sold+total)
      originals.set(lastItemId,{source:r,line:{
        originalItemId:lastItemId, sku:label(r.sku), itemName:label(r.item_name), unitCode:label(r.unit_code),
        decimalPlaces:places, unitPriceMinor:price, soldScaled:qty, eligible:true,
        originalDiscountMinor:discount, originalNetMinor:total, returnedScaled:0, remainingScaled:qty,
        remainingDiscountMinor:discount, remainingNetMinor:total
      }})
      continue
    }
    const original = originals.get(integer(r.original_item_id,1))
    check(original && r.movement_type === 'customer_return' && r.quantity_change_scaled === qty)
    const {source,line} = original
    check(['variant_id','sku','item_name','unit_code','unit_price_minor','unit_cost_minor']
      .every(k=>r[k] === source[k]))
    check(qty <= line.remainingScaled)
    line.returnedScaled += qty
    line.remainingScaled -= qty
    line.eligible = line.remainingScaled > 0
    const q = BigInt(line.soldScaled)
    const remaining = (amount:number) =>
      amount - Number((BigInt(amount)*BigInt(line.returnedScaled)+q/2n)/q)
    line.remainingNetMinor -= total
    line.remainingDiscountMinor -= discount
    check(line.remainingNetMinor === remaining(line.originalNetMinor) &&
      line.remainingDiscountMinor === remaining(line.originalDiscountMinor))
  }
  check(originals.size,'NOT_RETURNABLE')
  // A displaced return must not make its original line appear available again.
  check(!db.prepare(`SELECT 1 FROM sale_items o JOIN sale_items r ON r.original_item_id=o.id
    WHERE o.sale_id=? AND r.sale_id<>o.sale_id LIMIT 1`).get(saleId))
  const lines = Array.from(originals.values(),o=>o.line)
  const netMinor = lines.reduce((sum,line)=>sum+line.remainingNetMinor,0)
  for (const p of db.prepare('SELECT id,direction,amount_minor FROM payments WHERE sale_id=? ORDER BY id').iterate(saleId)) {
    lastPaymentId = integer(p.id,1)
    const amount = integer(p.amount_minor,1)
    check(p.direction === 'receipt' || p.direction === 'refund')
    paidMinor = integer(paidMinor + (p.direction === 'receipt' ? amount : -amount))
    check(paidMinor <= sold)
  }
  const balanceMinor = netMinor-paidMinor
  const b = db.prepare('SELECT * FROM sale_balances WHERE sale_id=?').get(saleId)
  check(customerId !== null || balanceMinor <= 0)
  check(b && b.customer_id === customerId && b.invoice_no === invoiceNo && b.net_minor === netMinor &&
    b.paid_minor === paidMinor && b.balance_minor === balanceMinor)
  return {saleId,invoiceNo,revision:{lastItemId,lastPaymentId},lines,netMinor,paidMinor,balanceMinor,
    eligible:lines.some(l=>l.eligible),refundDueMinor:Math.max(0,-balanceMinor)}
}

function exact(value: unknown, keys: string[], code:ReturnError='INVALID_INPUT') {
  check(value && typeof value === 'object' && !isProxy(value) && !Array.isArray(value),code)
  const proto = Object.getPrototypeOf(value)
  check((proto === Object.prototype || proto === null) && Reflect.ownKeys(value).length === keys.length &&
    keys.every(key=>{
      const d = Object.getOwnPropertyDescriptor(value,key)
      return d?.enumerable && 'value' in d
    }),code)
}

function copyRevision(saleId:number,expected:ReturnRequest['expected']) {
  exact(expected,['lastItemId','lastPaymentId'])
  check(Number.isSafeInteger(saleId) && saleId>0 &&
    Number.isSafeInteger(expected.lastItemId) && expected.lastItemId>0 &&
    Number.isSafeInteger(expected.lastPaymentId) && expected.lastPaymentId>=0,'INVALID_INPUT')
  return {saleId,expected:{...expected}}
}

// Copy only plain data before calling the database or any authorization hooks under the lock.
function copyRequest(input: ReturnRequest): ReturnRequest {
  exact(input,['saleId','expected','selection'])
  const {saleId,expected,selection} = input
  const base = copyRevision(saleId,expected)
  check(selection && typeof selection==='object' && !isProxy(selection),'INVALID_INPUT')
  const mode = Object.getOwnPropertyDescriptor(selection,'mode')?.value
  exact(selection,mode==='full' ? ['mode'] : ['mode','lines'])
  if (selection.mode==='full') return {...base,selection:{mode:'full'}}
  check(selection.mode==='partial','INVALID_INPUT')
  const rows = selection.lines
  check(!isProxy(rows) && Array.isArray(rows) && Object.getPrototypeOf(rows)===Array.prototype &&
    rows.length>0 && rows.length<=100 && Reflect.ownKeys(rows).length===rows.length+1,'INVALID_INPUT')
  const lines: {originalItemId:number; quantityScaled:number}[] = []
  const seen = new Set<number>()
  for (let i=0; i<rows.length; i++) {
    const d = Object.getOwnPropertyDescriptor(rows,i)
    check(d?.enumerable && 'value' in d,'INVALID_INPUT')
    exact(d.value,['originalItemId','quantityScaled'])
    const {originalItemId,quantityScaled} = d.value
    check(Number.isSafeInteger(originalItemId) && originalItemId>0 && !seen.has(originalItemId),'INVALID_INPUT')
    check(Number.isSafeInteger(quantityScaled) && quantityScaled>0,'INVALID_QUANTITY')
    seen.add(originalItemId)
    lines.push({originalItemId,quantityScaled})
  }
  return {...base,selection:{mode:'partial',lines}}
}

function calculate(invoice:ReturnInvoice,request:ReturnRequest): ReturnQuote {
  const {expected,selection} = request
  const {saleId,revision,balanceMinor,refundDueMinor} = invoice
  check(request.saleId===saleId && expected.lastItemId===revision.lastItemId &&
    expected.lastPaymentId===revision.lastPaymentId,'STALE_INVOICE')
  const selected = selection.mode==='full'
    ? invoice.lines.filter(l=>l.eligible).map(l=>({originalItemId:l.originalItemId,quantityScaled:l.remainingScaled}))
    : selection.lines
  check(selected.length>0,'NOT_RETURNABLE')
  const originals = new Map(invoice.lines.map(l=>[l.originalItemId,l]))
  let returnMinor = 0
  const lines = selected.map(({originalItemId,quantityScaled})=>{
    const line = originals.get(originalItemId)
    check(line?.eligible,'NOT_RETURNABLE')
    check(quantityScaled<=line.remainingScaled,'INVALID_QUANTITY')
    const sold = BigInt(line.soldScaled)
    const cumulative = BigInt(line.returnedScaled + quantityScaled)
    // Migration 006 rounds cumulative net and discount independently, then adds them.
    const left = (original:number) =>
      original - Number((BigInt(original)*cumulative + sold/2n)/sold)
    const remainingNetMinor = left(line.originalNetMinor)
    const remainingDiscountMinor = left(line.originalDiscountMinor)
    const totalMinor = integer(line.remainingNetMinor-remainingNetMinor)
    const discountMinor = integer(line.remainingDiscountMinor-remainingDiscountMinor)
    const grossMinor = integer(totalMinor+discountMinor)
    returnMinor = integer(returnMinor+totalMinor)
    return {originalItemId,quantityScaled,grossMinor,discountMinor,totalMinor,
      remainingScaled:line.remainingScaled-quantityScaled,remainingNetMinor,remainingDiscountMinor}
  })
  const debt = Math.max(0,balanceMinor)
  const debtReductionMinor = Math.min(returnMinor,debt)
  const newRefundDueMinor = returnMinor-debtReductionMinor
  const refundableMinor = integer(refundDueMinor+newRefundDueMinor)
  check(refundableMinor<=invoice.paidMinor && returnMinor<=invoice.netMinor)
  return {saleId,revision,lines,returnMinor,remainingNetMinor:invoice.netMinor-returnMinor,
    remainingDebtMinor:debt-debtReductionMinor,debtReductionMinor,previousRefundDueMinor:refundDueMinor,
    newRefundDueMinor,refundableMinor}
}

function copyRefunds(input:readonly Refund[],allowEmpty:boolean):Refund[] {
  check(!isProxy(input) && Array.isArray(input) && Object.getPrototypeOf(input)===Array.prototype &&
    input.length<=10 && (allowEmpty || input.length>0) &&
    Reflect.ownKeys(input).length===input.length+1,'INVALID_REFUND')
  const refunds:Refund[] = []
  for (let i=0;i<input.length;i++) {
    const d = Object.getOwnPropertyDescriptor(input,i)
    check(d?.enumerable && 'value' in d,'INVALID_REFUND')
    const p = d.value
    check(p && typeof p==='object' && !isProxy(p),'INVALID_REFUND')
    const hasRef = Object.prototype.hasOwnProperty.call(p,'reference')
    exact(p,hasRef ? ['method','amountMinor','reference'] : ['method','amountMinor'],'INVALID_REFUND')
    const {method,amountMinor} = p
    check(Number.isSafeInteger(amountMinor) && amountMinor>0,'INVALID_REFUND')
    check(method==='cash' || method==='card' || method==='transfer' || method==='wallet','INVALID_REFUND')
    if (!hasRef) {
      refunds.push({method,amountMinor})
      continue
    }
    const raw = p.reference
    check(method!=='cash' && typeof raw==='string' && raw.length<=200 &&
      !/[\p{C}\p{Zl}\p{Zp}]/u.test(raw),'INVALID_REFUND')
    const reference = raw.trim()
    check(reference && [...reference].length<=100 && !/^(?:\p{Nd}[ -]*){12,19}$/u.test(reference),'INVALID_REFUND')
    refunds.push({method,amountMinor,reference})
  }
  return refunds
}

function copySettlement(input:PostRefund):PostRefund {
  exact(input,['saleId','expected','expectedRefundableMinor','refunds'])
  const {saleId,expected,expectedRefundableMinor,refunds} = input
  check(Number.isSafeInteger(expectedRefundableMinor) && expectedRefundableMinor>=0,'INVALID_INPUT')
  return {...copyRevision(saleId,expected),expectedRefundableMinor,refunds:copyRefunds(refunds,false)}
}

function pay(db:DatabaseSync,invoice:ReturnInvoice,actorId:number,refunds:readonly Refund[]) {
  const insert = db.prepare(`INSERT INTO payments(sale_id,user_id,direction,method,amount_minor,reference)
    VALUES(?,?,'refund',?,?,?) RETURNING id`)
  const ids = refunds.map(p=>integer(insert.get(invoice.saleId,actorId,p.method,p.amountMinor,
    p.method==='cash'?null:p.reference??null)?.id,1))
  const rows = db.prepare(`SELECT id,user_id,direction,method,amount_minor,reference FROM payments
    WHERE sale_id=? AND id>? ORDER BY id`).all(invoice.saleId,invoice.revision.lastPaymentId)
  check(rows.length===refunds.length)
  for (const [i,p] of refunds.entries()) {
    const row = rows[i]
    check(row.id===ids[i] && row.user_id===actorId && row.direction==='refund' &&
      row.method===p.method && row.amount_minor===p.amountMinor &&
      row.reference===(p.method==='cash'?null:p.reference??null))
  }
  return ids
}

function copyPost(input: PostReturn): PostReturn {
  exact(input,['saleId','selection','expected','reason','expectedReturnMinor','expectedRefundableMinor','refunds'])
  const {saleId,selection,expected,reason,expectedReturnMinor,expectedRefundableMinor,refunds} = input
  check(typeof reason==='string' && /[^\s\p{C}\p{M}]/u.test(reason) &&
    !/[\p{Cc}\p{Cs}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u.test(reason) &&
    reason.trim().length<=1000 && Array.from(reason.trim()).length<=500,'INVALID_INPUT')
  check(Number.isSafeInteger(expectedReturnMinor) && expectedReturnMinor>=0 &&
    Number.isSafeInteger(expectedRefundableMinor) && expectedRefundableMinor>=0,'INVALID_INPUT')
  return {...copyRequest({saleId,selection,expected}),reason:reason.trim(),
    expectedReturnMinor,expectedRefundableMinor,refunds:copyRefunds(refunds,true)}
}

type Context = {actorId:number; owner:number; customerId:number|null}

function restore(db:DatabaseSync,invoice:ReturnInvoice,request:PostReturn,context:Context,quote:ReturnQuote) {
  const {actorId} = context
  const {saleId} = invoice
  const source = db.prepare('SELECT variant_id FROM sale_items WHERE id=? AND sale_id=? AND original_item_id IS NULL')
  const stock = db.prepare('SELECT quantity_scaled FROM inventory_balances WHERE variant_id=?')
  const targets = new Map<number,number>()
  const plan = quote.lines.map(line=>{
    const variant = integer(source.get(line.originalItemId,saleId)?.variant_id,1)
    const start = targets.get(variant) ?? integer(stock.get(variant)?.quantity_scaled)
    targets.set(variant,integer(start+line.quantityScaled))
    return {line,variant}
  })
  const movement = db.prepare(`INSERT INTO stock_movements
    (variant_id,user_id,movement_type,quantity_change_scaled,notes)
    VALUES(?,?,'customer_return',?,?) RETURNING id`)
  // Copy historical labels, price and private cost directly from the original sale.
  const item = db.prepare(`INSERT INTO sale_items(sale_id,variant_id,movement_id,original_item_id,sku,item_name,
    unit_code,quantity_scaled,unit_price_minor,unit_cost_minor,gross_minor,discount_minor)
    SELECT sale_id,variant_id,?,id,sku,item_name,unit_code,?,unit_price_minor,unit_cost_minor,?,?
    FROM sale_items WHERE sale_id=? AND id=? AND original_item_id IS NULL RETURNING id`)
  const written = plan.map(({line,variant})=>{
    const movementId = integer(movement.get(variant,actorId,line.quantityScaled,request.reason)?.id,1)
    const id = integer(item.get(movementId,line.quantityScaled,line.grossMinor,line.discountMinor,
      saleId,line.originalItemId)?.id,1)
    return {id,movementId,line}
  })
  const rows = db.prepare(`SELECT i.id,i.original_item_id,i.movement_id,i.quantity_scaled,i.total_minor,
      i.discount_minor,m.user_id,m.notes FROM sale_items i JOIN stock_movements m ON m.id=i.movement_id
      WHERE i.sale_id=? AND i.id>? ORDER BY i.id`).all(saleId,invoice.revision.lastItemId)
  check(rows.length===written.length)
  for (const [i,{id,movementId,line}] of written.entries()) {
    const row = rows[i]
    check(row.id===id && row.original_item_id===line.originalItemId && row.movement_id===movementId &&
      row.quantity_scaled===line.quantityScaled && row.total_minor===line.totalMinor &&
      row.discount_minor===line.discountMinor && row.user_id===actorId && row.notes===request.reason)
  }
  for (const [variant,target] of targets) check(stock.get(variant)?.quantity_scaled===target)
  return written.map(entry=>entry.id)
}

// The write lock covers eligibility, any stock restoration, every payout and final verification.
function record(db:DatabaseSync, invoice:ReturnInvoice, request:PostReturn|PostRefund, context:Context):PostedAdjustment {
  const {actorId,owner,customerId} = context
  const {saleId,invoiceNo,revision} = invoice
  check(request.expected.lastItemId===revision.lastItemId &&
    request.expected.lastPaymentId===revision.lastPaymentId,'STALE_INVOICE')
  const quote = 'selection' in request ? calculate(invoice,request) : null
  if (quote && 'selection' in request) check(quote.returnMinor===request.expectedReturnMinor,'STALE_INVOICE')
  const due = quote?.refundableMinor ?? invoice.refundDueMinor
  check(due===request.expectedRefundableMinor,'STALE_INVOICE')
  let refundedMinor = 0
  for (const p of request.refunds) {
    check(p.amountMinor<=due-refundedMinor,'INVALID_REFUND')
    refundedMinor+=p.amountMinor
  }
  const returnedMinor = quote?.returnMinor ?? 0
  function account() {
    if (customerId===null) return null
    const result = createCustomerReads(db).getCustomerBalance(customerId)
    if (!result.ok) throw new Invalid(result.code==='BUSY'?'BUSY':'FAILED')
    return result.data
  }
  const before = account()
  const remainingDue = due-refundedMinor
  const accountDue = before ? integer(before.refundDueMinor-invoice.refundDueMinor+remainingDue) : 0
  // Schema 17 writes exactly two rows per returned item and one per refund.
  const changes = ()=>integer(db.prepare('SELECT total_changes() AS n').get()?.n)
  const start = changes()
  const returnItemIds = quote && 'selection' in request
    ? restore(db,invoice,request,context,quote) : []
  const paymentIds = pay(db,invoice,actorId,request.refunds)
  check(changes()-start===returnItemIds.length*2+paymentIds.length)
  const after = reconstruct(db,saleId,invoiceNo,owner,customerId)
  check(after.netMinor===invoice.netMinor-returnedMinor && after.paidMinor===invoice.paidMinor-refundedMinor &&
    after.revision.lastItemId===(returnItemIds.at(-1)??revision.lastItemId) &&
    after.revision.lastPaymentId===(paymentIds.at(-1)??revision.lastPaymentId) &&
    after.balanceMinor===invoice.balanceMinor-returnedMinor+refundedMinor && after.refundDueMinor===remainingDue)
  if (before) {
    const current = account()
    check(current && current.owedMinor===before.owedMinor-(quote?.debtReductionMinor??0) &&
      current.refundDueMinor===accountDue && current.balanceMinor===current.owedMinor-accountDue)
  }
  return {saleId,revision:after.revision,returnItemIds,paymentIds,returnedMinor,refundedMinor,
    balanceMinor:after.balanceMinor}
}

export function createReturnsRepository(db:DatabaseSync,permissions:PermissionService) {
  function transact<T>(count:number, mode:'read'|'write',
    prepare:()=>{key:InvoiceKey; project:(invoice:ReturnInvoice,context:Context)=>T}):ReturnResult<T> {
    try {
      const actor = permissions.requirePermission('sales.return')
      check(actor && Number.isSafeInteger(actor.id) && actor.id>0,'FORBIDDEN')
      check(count === 1,'INVALID_INPUT')
      const {key,project} = prepare()
      const query = lookup(key)
      check(!db.isTransaction,'BUSY')
      db.exec(mode==='write'?'BEGIN IMMEDIATE':'BEGIN')
      try {
        if (mode==='write') check(permissions.requirePermission('sales.return')===actor,'FORBIDDEN')
        const header = db.prepare(`SELECT id,invoice_no,user_id,customer_id,instr(invoice_no,char(0)) AS nul
          FROM sales WHERE ${query.sql}`).get(query.value)
        check(header,'NOT_FOUND')
        const owner = integer(header.user_id,1)
        check(permissions.requireInvoice(owner) === actor,'FORBIDDEN')
        check(header.nul === 0)
        const customerId = header.customer_id === null ? null : integer(header.customer_id,1)
        if (customerId !== null) check(db.prepare('SELECT 1 FROM customers WHERE id=?').get(customerId))
        const invoice = reconstruct(db,integer(header.id,1),label(header.invoice_no),owner,customerId)
        const data = project(invoice,{actorId:actor.id,owner,customerId})
        if (mode==='read') db.exec('COMMIT')
        check(permissions.requirePermission('sales.return') === actor &&
          permissions.requireInvoice(owner) === actor,'FORBIDDEN')
        if (mode==='write') db.exec('COMMIT')
        return {ok:true,data}
      } finally {
        if (db.isTransaction) {
          try { db.exec('ROLLBACK') } catch (e) { db.close(); throw e }
        }
      }
    } catch (e) {
      if (e instanceof Invalid) return {ok:false,code:e.code}
      if (e instanceof Error && e.message === 'FORBIDDEN') return {ok:false,code:'FORBIDDEN'}
      if (e instanceof Error && 'errcode' in e && typeof e.errcode === 'number' &&
          [5,6].includes(e.errcode & 255)) return {ok:false,code:'BUSY'}
      if (e instanceof Error && 'code' in e && e.code === 'ERR_OUT_OF_RANGE') return {ok:false,code:'AMOUNT_OVERFLOW'}
      return {ok:false,code:'FAILED'}
    }
  }
  function getInvoice(key:InvoiceKey):ReturnResult<ReturnInvoice> {
    return transact<ReturnInvoice>(arguments.length,'read',()=>({key,project:invoice=>invoice}))
  }
  function quoteReturn(input:ReturnRequest):ReturnResult<ReturnQuote> {
    return transact<ReturnQuote>(arguments.length,'read',()=>{
      const request = copyRequest(input)
      return {key:{saleId:request.saleId},project:invoice=>calculate(invoice,request)}
    })
  }
  function postReturn(input:PostReturn):ReturnResult<PostedAdjustment> {
    return transact<PostedAdjustment>(arguments.length,'write',()=>{
      const request = copyPost(input)
      return {key:{saleId:request.saleId},project:(invoice,ctx)=>record(db,invoice,request,ctx)}
    })
  }
  function postRefund(input:PostRefund):ReturnResult<PostedAdjustment> {
    return transact<PostedAdjustment>(arguments.length,'write',()=>{
      const request = copySettlement(input)
      return {key:{saleId:request.saleId},project:(invoice,ctx)=>record(db,invoice,request,ctx)}
    })
  }
  return Object.freeze({getInvoice,quoteReturn,postReturn,postRefund})
}
