import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { isProxy } from 'node:util/types'
import type { PermissionService } from '../services/permissionService'
import type { InvoiceKey, ReturnQuote, ReturnRequest, ReturnError, ReturnInvoice, ReturnResult, ReturnableLine } from '../../shared/returns'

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

function exact(value: unknown, keys: string[]) {
  check(value && typeof value === 'object' && !isProxy(value) && !Array.isArray(value),'INVALID_INPUT')
  const proto = Object.getPrototypeOf(value)
  check((proto === Object.prototype || proto === null) && Reflect.ownKeys(value).length === keys.length &&
    keys.every(key=>{
      const d = Object.getOwnPropertyDescriptor(value,key)
      return d?.enumerable && 'value' in d
    }),'INVALID_INPUT')
}

// Copy only plain data before calling the database or any authorization hooks under the lock.
function copyRequest(input: ReturnRequest): ReturnRequest {
  exact(input,['saleId','expected','selection'])
  const {saleId,expected,selection} = input
  exact(expected,['lastItemId','lastPaymentId'])
  check(Number.isSafeInteger(saleId) && saleId>0 &&
    Number.isSafeInteger(expected.lastItemId) && expected.lastItemId>0 &&
    Number.isSafeInteger(expected.lastPaymentId) && expected.lastPaymentId>=0,'INVALID_INPUT')
  check(selection && typeof selection==='object' && !isProxy(selection),'INVALID_INPUT')
  const mode = Object.getOwnPropertyDescriptor(selection,'mode')?.value
  exact(selection,mode==='full' ? ['mode'] : ['mode','lines'])
  const base = {saleId,expected:{...expected}}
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

export function createReturnsRepository(db:DatabaseSync,permissions:PermissionService) {
  function read<T>(count:number, prepare:()=>{key:InvoiceKey; project:(invoice:ReturnInvoice)=>T}):ReturnResult<T> {
    try {
      const actor = permissions.requirePermission('sales.return')
      check(actor && Number.isSafeInteger(actor.id) && actor.id>0,'FORBIDDEN')
      check(count === 1,'INVALID_INPUT')
      const {key,project} = prepare()
      const query = lookup(key)
      check(!db.isTransaction,'BUSY')
      db.exec('BEGIN')
      try {
        const header = db.prepare(`SELECT id,invoice_no,user_id,customer_id,instr(invoice_no,char(0)) AS nul
          FROM sales WHERE ${query.sql}`).get(query.value)
        check(header,'NOT_FOUND')
        const owner = integer(header.user_id,1)
        check(permissions.requireInvoice(owner) === actor,'FORBIDDEN')
        check(header.nul === 0)
        const customerId = header.customer_id === null ? null : integer(header.customer_id,1)
        if (customerId !== null) check(db.prepare('SELECT 1 FROM customers WHERE id=?').get(customerId))
        const invoice = reconstruct(db,integer(header.id,1),label(header.invoice_no),owner,customerId)
        const data = project(invoice)
        db.exec('COMMIT')
        check(permissions.requirePermission('sales.return') === actor &&
          permissions.requireInvoice(owner) === actor,'FORBIDDEN')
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
    return read<ReturnInvoice>(arguments.length,()=>({key,project:invoice=>invoice}))
  }
  function quoteReturn(input:ReturnRequest):ReturnResult<ReturnQuote> {
    return read<ReturnQuote>(arguments.length,()=>{
      const request = copyRequest(input)
      return {key:{saleId:request.saleId},project:invoice=>calculate(invoice,request)}
    })
  }
  return Object.freeze({getInvoice,quoteReturn})
}
