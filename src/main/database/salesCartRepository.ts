import { priceResolvedCart } from './salesPricing.ts'
import type { DatabaseSync } from 'node:sqlite'
import { isProxy } from 'node:util/types'
import type { CheckoutItem } from '../../shared/catalog'
import type { CartLine, CartSource, CheckoutStock, ResolvedCart, SaleCart, SaleError, SaleResult } from '../../shared/sales'
import { isUnitPrecision, parseUnitQuantity } from '../../shared/unitQuantity.ts'
import { createProductRepository } from './productRepository.ts'

class CartError extends Error {
  readonly code: SaleError
  constructor(code: SaleError) { super(code); this.code = code }
}
function check(condition: unknown, code: SaleError = 'INVALID_INPUT'): asserts condition {
  if (!condition) throw new CartError(code)
}
function exact(value: unknown, keys: string[]): void {
  check(value && typeof value === 'object' && !isProxy(value) && !Array.isArray(value))
  const proto = Object.getPrototypeOf(value)
  check(proto === Object.prototype || proto === null)
  check(Reflect.ownKeys(value).length === keys.length && keys.every(key => {
    const d = Object.getOwnPropertyDescriptor(value,key)
    return d?.enumerable && 'value' in d
  }))
}
function positive(n: number): boolean { return Number.isSafeInteger(n) && n > 0 }

function copyCart(input: SaleCart, allowEmpty: boolean): SaleCart {
  exact(input,['lines','customerId','discountMinor'])
  const { lines, customerId, discountMinor } = input
  check(customerId === null || positive(customerId))
  check(Number.isSafeInteger(discountMinor) && discountMinor >= 0,'INVALID_DISCOUNT')
  check(!isProxy(lines) && Array.isArray(lines) && Object.getPrototypeOf(lines) === Array.prototype &&
    lines.length <= 100 && (allowEmpty || lines.length > 0) && Reflect.ownKeys(lines).length === lines.length + 1)
  const seen = new Set<number>()
  const result: CartLine[] = []
  for (let i=0; i<lines.length; i++) {
    const d = Object.getOwnPropertyDescriptor(lines,i)
    check(d?.enumerable && 'value' in d)
    const line: CartLine = d.value
    exact(line,['variantId','quantityScaled','expectedPriceMinor','discountMinor'])
    check(positive(line.variantId))
    check(!seen.has(line.variantId),'DUPLICATE_VARIANT')
    seen.add(line.variantId)
    check(positive(line.quantityScaled),'INVALID_QUANTITY')
    check(Number.isSafeInteger(line.expectedPriceMinor) && line.expectedPriceMinor >= 0)
    check(Number.isSafeInteger(line.discountMinor) && line.discountMinor >= 0,'INVALID_DISCOUNT')
    result.push({...line})
  }
  return { customerId, discountMinor, lines:result }
}

// Main only. The service owns authorization before and after this read snapshot.
export function createSalesCartRepository(db: DatabaseSync) {
  const catalog = createProductRepository(db, () => false)
  function snapshot<T>(work: () => T, locked = false): SaleResult<T> {
    try {
      if (locked) {
        check(db.isTransaction,'FAILED')
        return {ok:true,data:work()}
      }
      if (db.isTransaction) return {ok:false,code:'BUSY'}
      db.exec('BEGIN')
      try {
        const data = work()
        db.exec('COMMIT')
        return {ok:true,data}
      } finally {
        if (db.isTransaction) db.exec('ROLLBACK')
      }
    } catch (e) {
      if (e instanceof CartError) return {ok:false,code:e.code}
      if (e instanceof Error && 'errcode' in e && typeof e.errcode === 'number' &&
          [5,6].includes(e.errcode & 255)) return {ok:false,code:'BUSY'}
      return {ok:false,code:'FAILED'}
    }
  }

  function resolveId(source: CartSource): number {
    check(source && typeof source === 'object' && !isProxy(source))
    const mode = Object.getOwnPropertyDescriptor(source,'mode')?.value
    check(mode === 'variant' || mode === 'sku' || mode === 'barcode')
    exact(source,['mode',mode === 'variant' ? 'variantId' : mode])
    if (source.mode === 'variant') {
      check(positive(source.variantId))
      return source.variantId
    }
    const raw = source.mode === 'barcode' ? source.barcode : source.sku
    check(typeof raw === 'string' && raw.length <= 302)
    const found = catalog.lookup(source.mode === 'barcode'
      ? {mode:'barcode',barcode:raw.replace(/(?:\r\n|[\r\n\t])$/u,'')}
      : source)
    if (!found.ok) throw new CartError(found.code === 'BUSY' || found.code === 'INVALID_INPUT' ? found.code : 'FAILED')
    check(found.data.items.length === 1,'NOT_FOUND')
    return found.data.items[0].variantId
  }

  function load(ids: number[]) {
    const rows = db.prepare(`
      SELECT v.id,p.name_ar pa,p.name_en pe,v.name_ar va,v.name_en ve,
        v.sku,v.barcode,v.price_minor,u.code,u.name_ar ua,u.name_en ue,u.decimal_places,
        p.is_active AND v.is_active AND u.is_active AND
          (p.category_id IS NULL OR c.is_active=1) AS active,
        (SELECT coalesce(sum(quantity_change_scaled),0) FROM stock_movements WHERE variant_id=v.id) AS stock
      FROM product_variants v JOIN products p ON p.id=v.product_id
      JOIN units u ON u.id=v.unit_id LEFT JOIN categories c ON c.id=p.category_id
      WHERE v.id IN (${ids.map(()=>'?').join(',')})`).all(...ids)
    const byId = new Map(rows.map(r=>[r.id,r]))
    return ids.map(variantId=>{
      const r = byId.get(variantId)
      check(r && r.active === 1,'NOT_FOUND')
      const {pa,pe,va,ve,sku,barcode,price_minor,code,ua,ue,decimal_places,stock} = r
      check((typeof pa === 'string' || pa === null) && (typeof pe === 'string' || pe === null) &&
        (pa !== null || pe !== null) && (typeof va === 'string' || va === null) &&
        (typeof ve === 'string' || ve === null) && typeof sku === 'string' &&
        (barcode === null || typeof barcode === 'string') && typeof price_minor === 'number' &&
        Number.isSafeInteger(price_minor) && price_minor >= 0 && typeof code === 'string' &&
        typeof ua === 'string' && typeof ue === 'string' && isUnitPrecision(decimal_places) &&
        typeof stock === 'number' && Number.isSafeInteger(stock) && stock >= 0,'FAILED')
      const item: CheckoutItem = {
        variantId, sku, barcode, priceMinor:price_minor, available:stock>0,
        productName:pa === null ? {nameAr:null,nameEn:pe!} : {nameAr:pa,nameEn:pe},
        variantName:va === null ? {nameAr:null,nameEn:ve} : {nameAr:va,nameEn:ve},
        unit:{code,nameAr:ua,nameEn:ue,decimalPlaces:decimal_places}
      }
      return {item,stock}
    })
  }

  function prepare(input: SaleCart, allowDiscount: boolean, reportOnly = false, addition?: {source: CartSource; quantity?: string}) {
    const cart = copyCart(input,!!addition)
    check(allowDiscount === true || (cart.discountMinor === 0 &&
      cart.lines.every(line => line.discountMinor === 0)),'FORBIDDEN')
    if (cart.customerId !== null) {
      check(db.prepare('SELECT 1 FROM customers WHERE id=? AND is_active=1').get(cart.customerId),'NOT_FOUND')
    }
    const lines = [...cart.lines]
    const ids = lines.map(l=>l.variantId)
    const id = addition ? resolveId(addition.source) : null
    if (id !== null && !ids.includes(id)) ids.push(id)
    check(ids.length <= 100)
    const entries = load(ids)
    if (addition && id !== null) {
      const index = ids.indexOf(id)
      const item = entries[index].item
      const places = item.unit.decimalPlaces
      const raw = addition.quantity
      const amount = raw === undefined && places === 0 ? 1 :
        typeof raw === 'string' ? parseUnitQuantity(raw,places) : null
      check(amount !== null && positive(amount),'INVALID_QUANTITY')
      const prior = lines[index]
      if (prior) {
        check(Number.isSafeInteger(prior.quantityScaled + amount),'INVALID_QUANTITY')
        prior.quantityScaled += amount
      } else lines.push({variantId:id,quantityScaled:amount,expectedPriceMinor:item.priceMinor,discountMinor:0})
    }
    const availability = entries.map(({item,stock},i)=>({
      variantId:item.variantId, sufficient:lines[i].quantityScaled <= stock
    }))
    const stockCheck: CheckoutStock = {sufficient:availability.every(row=>row.sufficient),lines:availability}
    const items = entries.map(({item},i)=>{
      check(lines[i].expectedPriceMinor === item.priceMinor,'PRICE_CHANGED')
      check(reportOnly || availability[i].sufficient,'INSUFFICIENT_STOCK')
      return item
    })
    const resolved: ResolvedCart = {cart:{...cart,lines},items}
    const quote = priceResolvedCart(resolved)
    if (!quote.ok) throw new CartError(quote.code)
    return { resolved, quote:quote.data, stockCheck, entries }
  }

  return Object.freeze({
    resolveProduct: (source: CartSource) => snapshot(()=>load([resolveId(source)])[0].item),
    addItem: (cart: SaleCart, source: CartSource, quantity?: string, allowDiscount = false) =>
      snapshot(()=>prepare(cart,allowDiscount,false,{source,quantity}).resolved),
    validateCart: (cart: SaleCart, allowDiscount = false) => snapshot(()=>prepare(cart,allowDiscount).resolved),
    checkStock: (cart: SaleCart, allowDiscount = false) =>
      snapshot(()=>prepare(cart,allowDiscount,true).stockCheck),
    // Internal only. The checkout transaction owns BEGIN IMMEDIATE and rollback.
    quoteInsideCheckout: (cart: SaleCart, allowDiscount = false) =>
      snapshot(()=>{
        const {quote,entries} = prepare(cart,allowDiscount)
        const remaining = entries.map(({stock},i)=>stock - quote.lines[i].quantityScaled)
        return {quote,remaining}
      },true),
    quoteSale: (cart: SaleCart, allowDiscount = false) => snapshot(()=>prepare(cart,allowDiscount).quote)
  })
}
