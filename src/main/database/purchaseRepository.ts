import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { priceInvoice } from './invoicePricing.ts'
import { isProxy } from 'node:util/types'
import type { AddPurchaseItem, PurchaseDraft, PurchaseDraftLine, PurchaseError, PurchaseResult,
  PurchaseQuote, PurchaseSelection, PurchaseSource, ResolvedPurchaseDraft } from '../../shared/purchases'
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

export function createPurchaseRepository(db: DatabaseSync, permissions: PermissionService) {
  function read<T>(count: number, run: ()=>T): PurchaseResult<T> {
    function authorize() {
      try {
        const actor = permissions.requirePermission('purchases.manage')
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
      db.exec('BEGIN')
      try {
        check(staff.get(id,role),'FORBIDDEN')
        check(count === 1)
        result = {ok:true,data:run()}
        db.exec('COMMIT')
      } catch (e) {
        if (!(e instanceof DraftError)) throw e
        result = {ok:false,code:e.code}
      } finally {
        if (db.isTransaction) db.exec('ROLLBACK')
      }
      // Recheck outside the SQLite snapshot so live personnel changes are visible.
      check(authorize() === actor && actor.id === id && actor.role === role && staff.get(id,role),'FORBIDDEN')
      return result
    } catch (e) {
      if (e instanceof DraftError) return {ok:false,code:e.code}
      if (e instanceof Error && 'errcode' in e && typeof e.errcode === 'number' &&
          [5,6].includes(e.errcode & 255)) return {ok:false,code:'BUSY'}
      return {ok:false,code:'FAILED'}
    }
  }
  function resolveVariant(input: PurchaseSource) {
    return read(arguments.length,()=>resolve(db,input))
  }
  function validateDraft(input: PurchaseDraft) {
    return read(arguments.length,()=>validate(db,copyDraft(input,false)))
  }
  function quotePurchase(input: PurchaseDraft): PurchaseResult<PurchaseQuote> {
    return read(arguments.length,()=>{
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
    })
  }
  function addPurchaseItem(input: AddPurchaseItem): PurchaseResult<PurchaseDraft> {
    return read(arguments.length,()=>{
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
  return Object.freeze({resolveVariant,validateDraft,addPurchaseItem,quotePurchase})
}
