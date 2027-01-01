import { readReturnInvoice } from './purchaseReturnInvoice.ts'
import type { PurchaseEventKey, PurchaseEventFilter, ReceiveSupplierRefund, SupplierRefundReceipt, ReturnInvoice,
  PostPurchaseReturn, PostedPurchaseReturn, PurchaseReturnDraft, PurchaseReturnQuote, PurchaseReturnQuoteLine, ReturnInvoiceSearch } from '../../shared/purchaseReturns'
import { readPurchaseEvent, readPurchaseEvents, PurchaseReadError, readPurchase, readPurchaseHistory, readPurchasePayments } from './purchaseHistory.ts'
import type { PurchaseHistoryFilter, PurchaseKey, PurchasePaymentFilter } from '../../shared/purchases'
import { recordPayments } from './purchasePayments.ts'
import type { PayPurchaseInput, PurchasePayment, PurchaseSettlement } from '../../shared/purchases'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { insertPurchase } from './purchaseInvoice.ts'
import { priceInvoice } from './invoicePricing.ts'
import { isProxy } from 'node:util/types'
import type { AddPurchaseItem, PurchaseDraft, PurchaseDraftLine, PurchaseError, PurchaseResult,
  PostPurchaseInput, PostedPurchase, PurchaseQuote, PurchaseSelection, PurchaseSource, ResolvedPurchaseDraft } from '../../shared/purchases'
import { isUnitPrecision, parseUnitQuantity } from '../../shared/unitQuantity.ts'
import type { PermissionService } from '../services/permissionService'

class DraftError extends Error {
  readonly code: PurchaseError
  constructor(code: PurchaseError) { super(code); this.code = code }
}
function check(value: unknown, code: PurchaseError = 'INVALID_INPUT'): asserts value {
  if (!value) throw new DraftError(code)
}
function exact(value: unknown, keys: string[]) {
  check(value && typeof value === 'object' && !isProxy(value) && !Array.isArray(value))
  const proto = Object.getPrototypeOf(value)
  check(proto === null || proto === Object.prototype)
  check(Reflect.ownKeys(value).length === keys.length && keys.every(key => {
    const d = Object.getOwnPropertyDescriptor(value,key)
    return d?.enumerable && 'value' in d
  }))
}
const natural = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
const positive = (n: unknown): n is number => natural(n) && n > 0
function text(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max*2 && value.trim() === value &&
    !/[\p{Cc}\p{Cs}\p{Cf}]/u.test(value) && /[^\s\p{M}]/u.test(value) && [...value].length <= max
}

function copyPayments(input: readonly PurchasePayment[], initial: boolean): PurchasePayment[] {
  check(!isProxy(input) && Array.isArray(input) && Object.getPrototypeOf(input) === Array.prototype &&
    (initial || input.length > 0) && input.length <= 10 &&
    Reflect.ownKeys(input).length === input.length+1,'INVALID_PAYMENT')
  const copied: PurchasePayment[] = []
  for (let i=0; i<input.length; i++) {
    const d = Object.getOwnPropertyDescriptor(input,i)
    check(d?.enumerable && 'value' in d,'INVALID_PAYMENT')
    const payment: PurchasePayment = d.value
    try { exact(payment,['method','amountMinor','reference']) }
    catch { throw new DraftError('INVALID_PAYMENT') }
    const {method,amountMinor,reference} = payment
    check(['cash','card','transfer','wallet'].includes(method) && positive(amountMinor) &&
      (reference === null || text(reference,100)),'INVALID_PAYMENT')
    copied.push({method,amountMinor,reference})
  }
  return copied
}

function copyDraft(input: PurchaseDraft, adding: boolean): PurchaseDraft {
  exact(input,['supplierId','supplierInvoiceNo','lines','discountMinor'])
  const {supplierId,supplierInvoiceNo,lines,discountMinor} = input
  check(positive(supplierId) && (supplierInvoiceNo === null || text(supplierInvoiceNo,100)))
  check(natural(discountMinor),'INVALID_DISCOUNT')
  check(!isProxy(lines) && Array.isArray(lines) && Object.getPrototypeOf(lines) === Array.prototype &&
    (adding || lines.length > 0) && lines.length <= 100 && Reflect.ownKeys(lines).length === lines.length+1)
  const seen = new Set<number>()
  const copied: PurchaseDraftLine[] = []
  for (let i=0; i<lines.length; i++) {
    const d = Object.getOwnPropertyDescriptor(lines,i)
    check(d?.enumerable && 'value' in d)
    const line: PurchaseDraftLine = d.value
    exact(line,['variantId','quantity','unitCostMinor','discountMinor'])
    check(positive(line.variantId) && natural(line.unitCostMinor))
    check(natural(line.discountMinor),'INVALID_DISCOUNT')
    check(typeof line.quantity === 'string','INVALID_QUANTITY')
    check(!seen.has(line.variantId),'DUPLICATE_VARIANT')
    seen.add(line.variantId)
    copied.push({...line})
  }
  return {supplierId,supplierInvoiceNo,discountMinor,lines:copied}
}

// An incoming purchase may replenish a zero-stock variant.
const selectVariant = `SELECT v.id,v.sku,v.cost_minor,u.code,u.decimal_places,
    coalesce(p.name_ar,p.name_en) product,coalesce(v.name_ar,v.name_en) variant,
    p.is_active AND v.is_active AND u.is_active AND
      (p.category_id IS NULL OR c.is_active=1) active
  FROM product_variants v JOIN products p ON p.id=v.product_id
  JOIN units u ON u.id=v.unit_id LEFT JOIN categories c ON c.id=p.category_id WHERE `

function selection(row: Record<string,SQLOutputValue> | undefined): PurchaseSelection {
  check(row,'NOT_FOUND')
  check(row.active === 1,'INACTIVE')
  const {id,sku,product,variant,code,decimal_places,cost_minor} = row
  check(positive(id) && typeof sku === 'string' && sku.trim() && typeof product === 'string' &&
    product.trim() && (variant === null || (typeof variant === 'string' && variant.trim())) &&
    typeof code === 'string' && code.trim() && isUnitPrecision(decimal_places) && natural(cost_minor),'FAILED')
  return {variantId:id,sku,itemName:variant ? product+' / '+variant : product,
    unitCode:code,decimalPlaces:decimal_places,suggestedCostMinor:cost_minor}
}

function resolve(db: DatabaseSync, source: PurchaseSource) {
  check(source && typeof source === 'object' && !isProxy(source))
  const mode = Object.getOwnPropertyDescriptor(source,'mode')?.value
  check(mode === 'variant' || mode === 'sku' || mode === 'barcode')
  exact(source,['mode',mode === 'variant' ? 'variantId' : mode])
  if (source.mode === 'variant') {
    check(positive(source.variantId))
    return selection(db.prepare(selectVariant+'v.id=?').get(source.variantId))
  }
  const key = source.mode === 'sku' ? source.sku : source.barcode
  check(text(key,150))
  return selection(db.prepare(selectVariant+(source.mode === 'sku' ? 'v.sku=?' : 'v.barcode=?')).get(key))
}

function validate(db: DatabaseSync, draft: PurchaseDraft): ResolvedPurchaseDraft {
  const {supplierId,supplierInvoiceNo,discountMinor,lines} = draft
  const supplier = db.prepare('SELECT name,is_active FROM suppliers WHERE id=?').get(supplierId)
  check(supplier,'NOT_FOUND')
  check(supplier.is_active === 1,'INACTIVE')
  check(typeof supplier.name === 'string' && supplier.name.trim(),'FAILED')
  if (supplierInvoiceNo !== null) {
    check(!db.prepare('SELECT 1 FROM purchases WHERE supplier_id=? AND supplier_invoice_no=?')
      .get(supplierId,supplierInvoiceNo),'DUPLICATE_INVOICE')
  }
  const ids = lines.map(line=>line.variantId)
  const rows = db.prepare(selectVariant+'v.id IN ('+ids.map(()=>'?').join(',')+')').all(...ids)
  const variants = new Map(rows.map(row=>[row.id,row]))
  const resolved = lines.map(line=>{
    const item = selection(variants.get(line.variantId))
    const quantityScaled = parseUnitQuantity(line.quantity,item.decimalPlaces)
    check(positive(quantityScaled),'INVALID_QUANTITY')
    return {...item,quantityScaled,unitCostMinor:line.unitCostMinor,discountMinor:line.discountMinor}
  })
  return {supplierId,supplierName:supplier.name,supplierInvoiceNo,discountMinor,lines:resolved}
}

// Compare only plain data fields. Never call accessors or write caller-supplied snapshots.
function checkQuote(expected: PurchaseQuote | PurchaseReturnQuote, current: PurchaseQuote | PurchaseReturnQuote) {
  exact(expected,Object.keys(current))
  const {lines,...amounts} = current
  for (const key of Object.keys(amounts)) {
    check(Reflect.get(expected,key) === Reflect.get(amounts,key),'STALE_RECORD')
  }
  const supplied = expected.lines
  check(!isProxy(supplied) && Array.isArray(supplied) && Object.getPrototypeOf(supplied) === Array.prototype &&
    supplied.length <= 100 && Reflect.ownKeys(supplied).length === supplied.length+1)
  check(supplied.length === lines.length,'STALE_RECORD')
  for (const [i,line] of lines.entries()) {
    const field = Object.getOwnPropertyDescriptor(supplied,i)
    check(field?.enumerable && 'value' in field)
    exact(field.value,Object.keys(line))
    for (const key of Object.keys(line) as (keyof typeof line)[]) {
      check(field.value[key] === line[key],'STALE_RECORD')
    }
  }
}

function purchaseTransaction(db: DatabaseSync, permissions: Pick<PermissionService, 'requirePermission'>, returns = false) {
  function transact<T>(count: number, write: boolean, run: (actorId:number, requireRefund:()=>void)=>T,
    refundRequired = false): PurchaseResult<T> {
    function authorize() {
      try {
        const actor = permissions.requirePermission('purchases.manage')
        if (returns && permissions.requirePermission('purchases.return') !== actor) return null
        if (refundRequired && permissions.requirePermission('purchases.refund') !== actor) return null
        for (const permission of ['suppliers.manage','suppliers.balances','products.cost'] as const) {
          if (permissions.requirePermission(permission) !== actor) return null
        }
        return actor
      } catch { return null }
    }
    const actor = authorize()
    if (!actor || !positive(actor.id) || (actor.role !== 'admin' && actor.role !== 'manager')) {
      return {ok:false,code:'FORBIDDEN'}
    }
    const {id,role} = actor
    try {
      check(!db.isTransaction,'BUSY')
      const staff = db.prepare(`SELECT 1 FROM users u JOIN roles r ON r.id=u.role_id
        WHERE u.id=? AND r.code=? AND u.is_active=1 AND u.must_change_password=0`)
      let result: PurchaseResult<T>
      const verify = () => check(authorize() === actor && actor.id === id && actor.role === role &&
        staff.get(id,role),'FORBIDDEN')
      db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN')
      try {
        if (write) verify()
        else check(staff.get(id,role),'FORBIDDEN')
        check(count === 1)
        result = {ok:true,data:run(id, () => {
          // Once a split is requested, its grant also remains mandatory at commit.
          refundRequired = true
          verify()
        })}
        if (write) verify()
        db.exec('COMMIT')
      } catch (e) {
        if (!(e instanceof DraftError || e instanceof PurchaseReadError)) throw e
        result = {ok:false,code:e.code}
      } finally {
        if (db.isTransaction) {
          try { db.exec('ROLLBACK') } catch (error) { db.close(); throw error }
        }
      }
      // Recheck outside the SQLite snapshot so live personnel changes are visible.
      if (!write) verify()
      return result
    } catch (e) {
      if (e instanceof DraftError) return {ok:false,code:e.code}
      if (e instanceof Error && 'errcode' in e && typeof e.errcode === 'number' &&
          [5,6].includes(e.errcode & 255)) return {ok:false,code:'BUSY'}
      return {ok:false,code:'FAILED'}
    }
  }
  return transact
}

export function createPurchaseRepository(db: DatabaseSync, permissions: Pick<PermissionService, 'requirePermission'>) {
  const transact = purchaseTransaction(db, permissions)
  function resolveVariant(input: PurchaseSource) {
    return transact(arguments.length,false,()=>resolve(db,input))
  }
  function validateDraft(input: PurchaseDraft) {
    return transact(arguments.length,false,()=>validate(db,copyDraft(input,false)))
  }
  function calculate(input: PurchaseDraft): PurchaseQuote {
    const draft = validate(db,copyDraft(input,false))
    // The negotiated invoice cost is independent of the catalog suggestion.
    const priced = priceInvoice(draft.lines.map(line=>({
      variantId:line.variantId, decimalPlaces:line.decimalPlaces,
      quantityScaled:line.quantityScaled, unitAmountMinor:line.unitCostMinor,
      discountMinor:line.discountMinor
    })),draft.discountMinor)
    if (!priced.ok) throw new DraftError(priced.code)
    const lines = draft.lines.map((line,index)=>{
      const {variantId,sku,itemName,unitCode,decimalPlaces,quantityScaled,unitCostMinor} = line
      return {variantId,sku,itemName,unitCode,decimalPlaces,quantityScaled,unitCostMinor,
        ...priced.data.lines[index]}
    })
    return {...draft,...priced.data,lines}
  }
  function quotePurchase(input: PurchaseDraft): PurchaseResult<PurchaseQuote> {
    return transact(arguments.length,false,()=>calculate(input))
  }
  function postPurchase(input: PostPurchaseInput): PurchaseResult<PostedPurchase> {
    return transact(arguments.length,true,actorId=>{
      exact(input,['draft','expected','payments'])
      const payments = copyPayments(input.payments,true)
      const quote = calculate(input.draft)
      checkQuote(input.expected,quote)
      const result = insertPurchase(db,quote,actorId,payments)
      if (!result.ok) throw new DraftError(result.code)
      return result.data
    })
  }
  function payPurchase(input: PayPurchaseInput): PurchaseResult<PurchaseSettlement> {
    return transact(arguments.length,true,actorId=>{
      exact(input,['purchaseId','expectedBalanceMinor','payments'])
      const {purchaseId,expectedBalanceMinor} = input
      check(positive(purchaseId) && positive(expectedBalanceMinor))
      const payments = copyPayments(input.payments,false)
      const result = recordPayments(db,actorId,purchaseId,expectedBalanceMinor,payments,false)
      if (!result.ok) throw new DraftError(result.code)
      return result.data
    })
  }
  function addPurchaseItem(input: AddPurchaseItem): PurchaseResult<PurchaseDraft> {
    return transact(arguments.length,false,()=>{
      exact(input,['draft','source','quantity'])
      const draft = copyDraft(input.draft,true)
      const item = resolve(db,input.source)
      check(!draft.lines.some(line=>line.variantId === item.variantId),'DUPLICATE_VARIANT')
      check(draft.lines.length < 100)
      const line = {variantId:item.variantId,quantity:input.quantity,
        unitCostMinor:item.suggestedCostMinor,discountMinor:0}
      const next = {...draft,lines:[...draft.lines,line]}
      validate(db,next)
      return next
    })
  }
  function getPurchase(input: PurchaseKey) {
    return transact(arguments.length,false,()=>readPurchase(db,input))
  }
  function listPurchases(filter: PurchaseHistoryFilter = {}) {
    return transact(Math.max(1,arguments.length),false,()=>readPurchaseHistory(db,filter))
  }
  function listPurchasePayments(filter: PurchasePaymentFilter) {
    return transact(arguments.length,false,()=>readPurchasePayments(db,filter))
  }
  return Object.freeze({getPurchase,listPurchases,listPurchasePayments,resolveVariant,validateDraft,addPurchaseItem,quotePurchase,postPurchase,payPurchase})
}

// Validate data descriptors before reading untrusted properties. Copy into an
// item map so repeated lines cannot spend the same quantity twice.
function returnSelection(input: PurchaseReturnDraft) {
  exact(input, ['purchaseId','selection'])
  check(positive(input.purchaseId))
  const s = input.selection
  check(s && typeof s === 'object' && !isProxy(s))
  const mode = Object.getOwnPropertyDescriptor(s,'mode')?.value
  exact(s, mode === 'full' ? ['mode'] : ['mode','lines'])
  if (s.mode === 'full') return null
  check(s.mode === 'partial')
  const lines = s.lines
  check(!isProxy(lines) && Array.isArray(lines) && Object.getPrototypeOf(lines) === Array.prototype &&
    lines.length > 0 && lines.length <= 100 && Reflect.ownKeys(lines).length === lines.length + 1)
  const picks = new Map<number,number|string>()
  for (let i=0; i<lines.length; i++) {
    const d = Object.getOwnPropertyDescriptor(lines,i)
    check(d?.enumerable && 'value' in d)
    const row = d.value
    check(row && typeof row === 'object' && !isProxy(row))
    const decimal = Object.hasOwn(row,'quantity')
    exact(row, ['itemId',decimal ? 'quantity' : 'quantityScaled'])
    const itemId = row.itemId
    const value = decimal ? row.quantity : row.quantityScaled
    check(positive(itemId))
    check(decimal ? typeof value === 'string' : positive(value),'INVALID_QUANTITY')
    check(!picks.has(itemId),'INVALID_RETURN')
    picks.set(itemId,value)
  }
  return picks
}

// Read through the caller's transaction so posting can later repeat the quote
// under BEGIN IMMEDIATE. No amount or prior return count comes from the client.
function calculatePurchaseReturn(db: DatabaseSync, input: PurchaseReturnDraft) {
  const picks = returnSelection(input)
  const invoice = readReturnInvoice(db,{purchaseId:input.purchaseId})
  const lines: PurchaseReturnQuoteLine[] = []
  let grossMinor = 0, discountMinor = 0, creditMinor = 0
  for (const line of invoice.lines) {
    const {itemId, returnedQuantityScaled:previousScaled} = line
    const value = picks ? picks.get(itemId) : line.remainingQuantityScaled
    if (value === undefined || value === 0) continue
    const quantityScaled = typeof value === 'string' ? parseUnitQuantity(value,line.decimalPlaces) : value
    check(positive(quantityScaled),'INVALID_QUANTITY')
    check(quantityScaled <= line.remainingQuantityScaled,'INVALID_QUANTITY')
    check(quantityScaled <= line.stockScaled,'INSUFFICIENT_STOCK')

    // Match check_purchase_return_line in migration 007 exactly. Round
    // cumulative net and discount separately, then take their differences.
    const total = BigInt(line.quantityScaled)
    const before = BigInt(previousScaled)
    const after = before + BigInt(quantityScaled)
    const half = total / 2n
    check(BigInt(line.grossMinor)*after + half <= 9223372036854775807n,'AMOUNT_OVERFLOW')
    const delta = (amount:number) => {
      const n = BigInt(amount)
      return Number((n*after + half)/total - (n*before + half)/total)
    }
    const discount = delta(line.discountMinor)
    const net = delta(line.totalMinor)
    const gross = net + discount
    check(net <= line.remainingMinor,'FAILED')
    lines.push({itemId,quantityScaled,previousScaled,grossMinor:gross,discountMinor:discount,
      netMinor:net,remainingMinor:line.remainingMinor-net,
      remainingQuantityScaled:line.remainingQuantityScaled-quantityScaled})
    grossMinor += gross
    discountMinor += discount
    creditMinor += net
  }
  check(lines.length && (!picks || lines.length === picks.size),'INVALID_RETURN')
  check(natural(grossMinor) && natural(discountMinor) && natural(creditMinor) &&
    grossMinor-discountMinor === creditMinor && creditMinor <= invoice.netMinor,'AMOUNT_OVERFLOW')
  const balanceBefore = invoice.balanceMinor
  const balanceAfter = balanceBefore - creditMinor
  const debtReductionMinor = Math.min(invoice.outstandingMinor,creditMinor)
  const newRefundMinor = creditMinor - debtReductionMinor
  const pendingMinor = Math.max(0,-balanceAfter)
  check(Number.isSafeInteger(balanceAfter) && pendingMinor === invoice.pendingRefundMinor + newRefundMinor &&
    pendingMinor <= invoice.paidMinor,'FAILED')
  const quote: PurchaseReturnQuote = {purchaseId:invoice.purchaseId,balanceBefore,lines,grossMinor,discountMinor,creditMinor,
    remainingMinor:invoice.netMinor-creditMinor,debtReductionMinor,newRefundMinor,pendingMinor,balanceAfter}
  return {invoice,quote}
}


// Called only inside purchaseTransaction's writer lock. All monetary values,
// identifiers and labels come from the verified invoice and freshly computed quote.
function recordReturn(db: DatabaseSync, actorId: number, input: PostPurchaseReturn, requireRefund:()=>void): PostedPurchaseReturn {
  exact(input,['purchaseId','selection','expected','reason','refunds'])
  const {purchaseId,selection,expected,reason,refunds} = input
  check(typeof reason === 'string' && !/[\p{Cc}\p{Cs}\p{Cf}\p{Zl}\p{Zp}]/u.test(reason) &&
    text(reason.trim(),500),'INVALID_REASON')
  const notes = reason.trim()
  const parts = copyPayments(refunds,true)
  if (parts.length) requireRefund()
  const {invoice,quote} = calculatePurchaseReturn(db,{purchaseId,selection})
  checkQuote(expected,quote)

  const movement = db.prepare(`INSERT INTO stock_movements
    (variant_id,user_id,movement_type,quantity_change_scaled,notes)
    VALUES(?,?,'supplier_return',?,?) RETURNING id`)
  const item = db.prepare(`INSERT INTO purchase_items
    (purchase_id,variant_id,movement_id,original_item_id,sku,item_name,unit_code,
     quantity_scaled,unit_cost_minor,gross_minor,discount_minor)
    VALUES(?,?,?,?,?,?,?,?,?,?,?) RETURNING id`)
  const originals = new Map(invoice.lines.map(l => [l.itemId,l]))
  const returnItemIds: number[] = [], movementIds: number[] = []
  for (const line of quote.lines) {
    const o = originals.get(line.itemId)
    check(o,'FAILED')
    const mid = movement.get(o.variantId,actorId,-line.quantityScaled,notes)?.id
    check(positive(mid),'FAILED')
    const id = item.get(purchaseId,o.variantId,mid,o.itemId,o.sku,o.itemName,o.unitCode,
      line.quantityScaled,o.unitCostMinor,line.grossMinor,line.discountMinor)?.id
    check(positive(id),'FAILED')
    movementIds.push(mid)
    returnItemIds.push(id)
  }

  const after = readReturnInvoice(db,{purchaseId})
  check(after.balanceMinor === quote.balanceAfter && after.netMinor === quote.remainingMinor &&
    after.returnCount === invoice.returnCount + quote.lines.length &&
    after.paymentCount === invoice.paymentCount && after.refundCount === invoice.refundCount &&
    after.pendingRefundMinor === quote.pendingMinor,'FAILED')
  const current = new Map(after.lines.map(l => [l.itemId,l]))
  const linked = db.prepare(`SELECT 1 FROM purchase_items i JOIN stock_movements m ON m.id=i.movement_id
    WHERE i.id=? AND i.purchase_id=? AND i.original_item_id=? AND m.id=? AND m.user_id=? AND m.notes=?
      AND i.quantity_scaled=? AND i.gross_minor=? AND i.discount_minor=?`)
  for (const [index,line] of quote.lines.entries()) {
    const old = originals.get(line.itemId), now = current.get(line.itemId)
    check(old && now && now.stockScaled === old.stockScaled-line.quantityScaled &&
      now.remainingQuantityScaled === line.remainingQuantityScaled && now.remainingMinor === line.remainingMinor &&
      linked.get(returnItemIds[index],purchaseId,line.itemId,movementIds[index],actorId,notes,
        line.quantityScaled,line.grossMinor,line.discountMinor),'FAILED')
  }
  return {...collectRefunds(db,actorId,after,parts),returnItemIds,movementIds}
}

// Both paths own BEGIN IMMEDIATE. The invoice's negative balance, never the
// supplier's net position, limits receipts. Never add an unchecked split total.
function collectRefunds(db: DatabaseSync, actorId: number, before: ReturnInvoice,
  refunds: readonly PurchasePayment[]): SupplierRefundReceipt {
  const {purchaseId, supplierId} = before
  let pendingMinor = before.pendingRefundMinor
  for (const part of refunds) {
    check(part.amountMinor <= pendingMinor,'INVALID_PAYMENT')
    pendingMinor -= part.amountMinor
  }
  const receivedMinor = before.pendingRefundMinor - pendingMinor
  const refundIds: number[] = []
  const insert = db.prepare(`INSERT INTO supplier_payments
    (purchase_id,user_id,direction,method,amount_minor,reference)
    VALUES(?,?,'refund',?,?,?) RETURNING id`)
  for (const {method,amountMinor,reference} of refunds) {
    const id = insert.get(purchaseId,actorId,method,amountMinor,reference)?.id
    check(positive(id),'FAILED')
    refundIds.push(id)
  }

  const after = refunds.length ? readReturnInvoice(db,{purchaseId}) : before
  check(after.supplierId === supplierId && after.netMinor === before.netMinor &&
    after.sentMinor === before.sentMinor && after.paymentCount === before.paymentCount &&
    after.refundCount === before.refundCount + refunds.length &&
    after.refundedMinor === before.refundedMinor + receivedMinor &&
    after.balanceMinor === before.balanceMinor + receivedMinor &&
    after.pendingRefundMinor === pendingMinor && after.returnCount === before.returnCount &&
    after.lines.length === before.lines.length && after.lines.every((l,i) =>
      l.itemId === before.lines[i].itemId && l.stockScaled === before.lines[i].stockScaled &&
      l.remainingQuantityScaled === before.lines[i].remainingQuantityScaled),'FAILED')
  const match = db.prepare(`SELECT 1 FROM supplier_payments WHERE id=? AND purchase_id=?
    AND user_id=? AND direction='refund' AND method=? AND amount_minor=? AND reference IS ?`)
  for (const [i,p] of refunds.entries()) {
    check(match.get(refundIds[i],purchaseId,actorId,p.method,p.amountMinor,p.reference),'FAILED')
  }
  const account = db.prepare(`SELECT sum(max(balance_minor,0)) <= ? AND
    sum(max(-balance_minor,0)) <= ? AS safe FROM purchase_balances WHERE supplier_id=?`)
    .get(Number.MAX_SAFE_INTEGER,Number.MAX_SAFE_INTEGER,supplierId)
  check(account?.safe === 1,'AMOUNT_OVERFLOW')
  return {purchaseId,refundIds,receivedMinor,balanceMinor:after.balanceMinor,pendingMinor}
}

export function createPurchaseReturnRepository(db: DatabaseSync, permissions: Pick<PermissionService, 'requirePermission'>) {
  const transact = purchaseTransaction(db, permissions, true)
  function lookup(key: PurchaseKey) {
    return transact(arguments.length, false, () => readReturnInvoice(db, key))
  }
  function search(filter: ReturnInvoiceSearch) {
    return transact(arguments.length, false, () => readPurchaseHistory(db, filter, true))
  }
  function quote(input: PurchaseReturnDraft) {
    return transact(arguments.length, false, () => calculatePurchaseReturn(db,input).quote)
  }
  function post(input: PostPurchaseReturn) {
    return transact(arguments.length, true, (actorId,requireRefund) => recordReturn(db,actorId,input,requireRefund))
  }
  function receive(input: ReceiveSupplierRefund) {
    return transact(arguments.length, true, actorId => {
      exact(input,['purchaseId','expectedPendingMinor','refunds'])
      const {purchaseId,expectedPendingMinor,refunds} = input
      check(positive(purchaseId) && natural(expectedPendingMinor))
      const parts = copyPayments(refunds,false)
      const invoice = readReturnInvoice(db,{purchaseId})
      check(invoice.pendingRefundMinor === expectedPendingMinor,'STALE_RECORD')
      return collectRefunds(db,actorId,invoice,parts)
    }, true)
  }
  function history(filter: PurchaseEventFilter = {}) {
    return transact(Math.max(1,arguments.length), false, () => readPurchaseEvents(db,filter))
  }
  function detail(key: PurchaseEventKey) {
    return transact(arguments.length, false, () => readPurchaseEvent(db,key))
  }
  return Object.freeze({lookup, search, quote, post, receive, history, detail})
}
