import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import type { CatalogError, CatalogResult, NewVariant, ProductDraft, ProductDetail, ProductVariant, Product, ProductFilter, Page, InventoryBalance, SaveProductInput, SetActiveInput, LookupInput, CheckoutItem } from '../../shared/catalog'

class ProductError extends Error {
  readonly code: CatalogError
  constructor(code: CatalogError) { super(code); this.code = code }
}
function fail(code: CatalogError): never { throw new ProductError(code) }
function integer(value: unknown, min = 0): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min
}
function record(value: unknown, required: string[], optional: string[] = []): void {
  if (!value || typeof value !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) ||
      required.some(k => !Object.hasOwn(value, k)) || Reflect.ownKeys(value).some(k => {
        const d = Object.getOwnPropertyDescriptor(value, k)
        return typeof k !== 'string' || ![...required, ...optional].includes(k) || !d?.enumerable || !('value' in d)
      })) fail('INVALID_INPUT')
}
function clean(value: unknown): string {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\uD800-\uDFFF]/u.test(value)) fail('INVALID_INPUT')
  const s = value.trim()
  if (Array.from(s).length > 150 || (s && !/[^\s\p{Cf}]/u.test(s))) fail('INVALID_INPUT')
  return s
}
function nullable(value: unknown): string | null { return value === null ? null : clean(value) || null }

// Main-process only. Actor ID and permission callback must come from the trusted session.
export function createProductRepository(db: DatabaseSync, authorizeWrite: () => boolean) {
  function createProduct(values: ProductDraft<NewVariant>, actorId: number): CatalogResult<ProductDetail> {
    let owned = false
    try {
      if (db.isTransaction) fail('BUSY')
      db.exec('BEGIN IMMEDIATE')
      owned = true
      if (authorizeWrite() !== true) {
        db.exec('COMMIT')
        owned = false
        fail('FORBIDDEN')
      }
      if (!integer(actorId, 1) || !db.prepare('SELECT id FROM users WHERE id=? AND is_active=1').get(actorId)) fail('FORBIDDEN')
      record(values, ['nameAr','nameEn','categoryId','kind','variants'])
      const nameAr = nullable(values.nameAr), nameEn = nullable(values.nameEn)
      if (!nameAr && !nameEn) fail('INVALID_INPUT')
      const { categoryId, kind, variants } = values
      if (categoryId !== null) {
        if (!integer(categoryId, 1)) fail('INVALID_INPUT')
        const category = db.prepare('SELECT is_active FROM categories WHERE id=?').get(categoryId)
        if (!category) fail('NOT_FOUND')
        if (category.is_active !== 1) fail('INACTIVE')
      }
      if (!Array.isArray(variants) || variants.length < 1 || variants.length > 100 ||
          (kind !== 'simple' && kind !== 'variable') || (kind === 'simple' && variants.length !== 1)) fail('INVALID_INPUT')
      const product = db.prepare('INSERT INTO products(category_id,name_ar,name_en) VALUES(?,?,?) RETURNING id,created_at').get(categoryId,nameAr,nameEn)
      if (!product || !integer(product.id,1) || typeof product.created_at !== 'string') fail('FAILED')
      const productId = product.id
      const created: ProductVariant[] = []
      for (const v of variants) {
        record(v,['nameAr','nameEn','unitId','sku','barcode','costMinor','priceMinor','lowStockThresholdScaled'],['openingQuantityScaled'])
        const ar = nullable(v.nameAr), en = nullable(v.nameEn)
        if (kind === 'simple' ? ar !== null || en !== null : !ar && !en) fail('INVALID_INPUT')
        const {unitId,costMinor,priceMinor,lowStockThresholdScaled} = v
        const opening = v.openingQuantityScaled === undefined ? 0 : v.openingQuantityScaled
        if (!integer(unitId,1) || !integer(costMinor) || !integer(priceMinor) || !integer(lowStockThresholdScaled) || !integer(opening)) fail('INVALID_INPUT')
        const unit = db.prepare('SELECT is_active FROM units WHERE id=?').get(unitId)
        if (!unit) fail('NOT_FOUND')
        if (unit.is_active !== 1) fail('INACTIVE')
        let sku = clean(v.sku)
        if (!sku) {
          do { sku = 'SKU-' + randomUUID().toUpperCase() } while (db.prepare('SELECT id FROM product_variants WHERE sku=?').get(sku))
        }
        const barcode = nullable(v.barcode)
        if (db.prepare('SELECT id FROM product_variants WHERE sku=?').get(sku)) fail('DUPLICATE_SKU')
        if (barcode !== null && db.prepare('SELECT id FROM product_variants WHERE barcode=?').get(barcode)) fail('DUPLICATE_BARCODE')
        const row = db.prepare(`INSERT INTO product_variants(product_id,unit_id,name_ar,name_en,sku,barcode,cost_minor,price_minor,low_stock_threshold_scaled)
          VALUES(?,?,?,?,?,?,?,?,?) RETURNING id,created_at`).get(productId,unitId,ar,en,sku,barcode,costMinor,priceMinor,lowStockThresholdScaled)
        if (!row || !integer(row.id,1) || typeof row.created_at !== 'string') fail('FAILED')
        if (opening > 0) db.prepare(`INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled) VALUES(?,?,'opening',?)`).run(row.id,actorId,opening)
        const names = ar !== null ? {nameAr:ar,nameEn:en} : en !== null ? {nameAr:null,nameEn:en} : {nameAr:null,nameEn:null}
        created.push({...names,id:row.id,productId,unitId,sku,barcode,costMinor,priceMinor,lowStockThresholdScaled,active:true,createdAt:row.created_at})
      }
      const names = nameAr !== null ? {nameAr,nameEn} : {nameAr:null,nameEn:nameEn!}
      const detail: ProductDetail = {...names,id:productId,categoryId,active:true,createdAt:product.created_at,variants:created as [ProductVariant,...ProductVariant[]]}
      db.exec('COMMIT')
      owned = false
      return {ok:true,data:detail}
    } catch (error) {
      if (owned && db.isTransaction) db.exec('ROLLBACK')
      if (error instanceof ProductError) return {ok:false,code:error.code}
      if (error instanceof Error && 'errcode' in error && typeof error.errcode === 'number' && [5,6].includes(error.errcode & 255)) return {ok:false,code:'BUSY'}
      return {ok:false,code:'FAILED'}
    }
  }
  // Reads are internal; the future catalog service must authorize management access.
  type Row = Record<string, SQLOutputValue>
  function number(value: SQLOutputValue, min = 0): number {
    if (!integer(value, min)) fail('FAILED')
    return value
  }
  function text(value: SQLOutputValue): string {
    if (typeof value !== 'string') fail('FAILED')
    return value
  }
  function optionalText(value: SQLOutputValue): string | null {
    return value === null ? null : text(value)
  }
  function flag(value: SQLOutputValue): boolean {
    if (value !== 0 && value !== 1) fail('FAILED')
    return value === 1
  }
  function decodeProduct(row: Row): Product {
    const ar = optionalText(row.name_ar), en = optionalText(row.name_en)
    const names = ar !== null ? {nameAr:ar,nameEn:en} : en !== null ? {nameAr:null,nameEn:en} : fail('FAILED')
    return {...names,id:number(row.id,1),categoryId:row.category_id === null ? null : number(row.category_id,1),active:flag(row.is_active),createdAt:text(row.created_at)}
  }
  function decodeVariant(row: Row): ProductVariant {
    const ar = optionalText(row.name_ar), en = optionalText(row.name_en)
    const names = ar !== null ? {nameAr:ar,nameEn:en} : en !== null ? {nameAr:null,nameEn:en} : {nameAr:null,nameEn:null}
    return {...names,id:number(row.id,1),productId:number(row.product_id,1),unitId:number(row.unit_id,1),sku:text(row.sku),barcode:optionalText(row.barcode),costMinor:number(row.cost_minor),priceMinor:number(row.price_minor),lowStockThresholdScaled:number(row.low_stock_threshold_scaled),active:flag(row.is_active),createdAt:text(row.created_at)}
  }
  function read<T>(work: () => T): CatalogResult<T> {
    try { return {ok:true,data:work()} }
    catch (error) {
      if (error instanceof ProductError) return {ok:false,code:error.code}
      if (error instanceof Error && 'errcode' in error && typeof error.errcode === 'number' && [5,6].includes(error.errcode & 255)) return {ok:false,code:'BUSY'}
      return {ok:false,code:'FAILED'}
    }
  }
  const productColumns = 'p.id,p.category_id,p.name_ar,p.name_en,p.is_active,p.created_at'
  const variantColumns = 'id,product_id,unit_id,name_ar,name_en,sku,barcode,cost_minor,price_minor,low_stock_threshold_scaled,is_active,created_at'
  function listProducts(filter: ProductFilter = {}): CatalogResult<Page<Product>> {
    return read(() => {
      record(filter, [], ['search','active','categoryId','limit','offset'])
      const {search='',active,categoryId,limit=25,offset=0} = filter
      if (!integer(limit,1) || limit > 100 || !integer(offset) ||
          (active !== undefined && typeof active !== 'boolean') ||
          (categoryId !== undefined && categoryId !== null && !integer(categoryId,1))) fail('INVALID_INPUT')
      const q = clean(search), a = active === undefined ? null : Number(active)
      const rows = db.prepare(`SELECT ${productColumns} FROM products p
        WHERE (? IS NULL OR p.is_active=?) AND (?=0 OR p.category_id IS ?)
        AND (?='' OR instr(p.name_ar,?)>0 OR instr(lower(p.name_en),lower(?))>0
          OR EXISTS (SELECT 1 FROM product_variants v WHERE v.product_id=p.id AND
            (instr(v.name_ar,?)>0 OR instr(lower(v.name_en),lower(?))>0 OR instr(lower(v.sku),lower(?))>0 OR instr(v.barcode,?)>0)))
        ORDER BY coalesce(p.name_ar,p.name_en) COLLATE NOCASE,p.id LIMIT ? OFFSET ?`)
        .all(a,a,Number(categoryId !== undefined),categoryId ?? null,q,q,q,q,q,q,q,limit+1,offset)
      return {items:rows.slice(0,limit).map(decodeProduct),more:rows.length>limit}
    })
  }
  function getProduct(id: number): CatalogResult<ProductDetail> {
    return read(() => {
      if (!integer(id,1)) fail('INVALID_INPUT')
      // One statement gives a consistent product and variant snapshot.
      const rows = db.prepare(`SELECT ${productColumns},v.id AS variant_id,v.product_id,v.unit_id,
        v.name_ar AS variant_ar,v.name_en AS variant_en,v.sku,v.barcode,v.cost_minor,v.price_minor,
        v.low_stock_threshold_scaled,v.is_active AS variant_active,v.created_at AS variant_created
        FROM products p LEFT JOIN product_variants v ON v.product_id=p.id WHERE p.id=? ORDER BY v.id`).all(id)
      if (!rows.length) fail('NOT_FOUND')
      const product = decodeProduct(rows[0])
      const variants = rows.map(r => decodeVariant({...r,id:r.variant_id,name_ar:r.variant_ar,name_en:r.variant_en,is_active:r.variant_active,created_at:r.variant_created}))
      return {...product,variants:variants as [ProductVariant,...ProductVariant[]]}
    })
  }
  function getVariant(id: number): CatalogResult<ProductVariant> {
    return read(() => {
      if (!integer(id,1)) fail('INVALID_INPUT')
      const row = db.prepare(`SELECT ${variantColumns} FROM product_variants WHERE id=?`).get(id)
      if (!row) fail('NOT_FOUND')
      return decodeVariant(row)
    })
  }
  function getInventoryBalance(variantId: number): CatalogResult<InventoryBalance> {
    return read(() => {
      if (!integer(variantId,1)) fail('INVALID_INPUT')
      const r = db.prepare('SELECT variant_id,sku,unit_code,decimal_places,quantity_scaled,low_stock_threshold_scaled,is_low_stock FROM inventory_balances WHERE variant_id=?').get(variantId)
      if (!r) fail('NOT_FOUND')
      const decimalPlaces = number(r.decimal_places)
      if (decimalPlaces !== 0 && decimalPlaces !== 1 && decimalPlaces !== 2 && decimalPlaces !== 3) fail('FAILED')
      return {variantId:number(r.variant_id,1),sku:text(r.sku),unitCode:text(r.unit_code),decimalPlaces,quantityScaled:number(r.quantity_scaled),lowStockThresholdScaled:number(r.low_stock_threshold_scaled),isLowStock:flag(r.is_low_stock)}
    })
  }
  // Compare the entire catalog snapshot under the same write lock as the update.
  function saveProduct(input: SaveProductInput, actorId: number): CatalogResult<ProductDetail> {
    return read(() => {
      if (input?.mode === 'create') {
        record(input,['mode','values'])
        const result = createProduct(input.values,actorId)
        if (!result.ok) fail(result.code)
        return result.data
      }
      record(input,['mode','expected','values'])
      if (input.mode !== 'edit') fail('INVALID_INPUT')
      if (db.isTransaction) fail('BUSY')
      db.exec('BEGIN IMMEDIATE')
      try {
        if (authorizeWrite() !== true) { db.exec('COMMIT'); fail('FORBIDDEN') }
        if (!integer(actorId,1) || !db.prepare('SELECT id FROM users WHERE id=? AND is_active=1').get(actorId)) fail('FORBIDDEN')
        const {expected,values} = input
        const productKeys = ['id','nameAr','nameEn','categoryId','active','createdAt','variants'] as const
        const variantKeys = ['id','productId','unitId','nameAr','nameEn','sku','barcode','costMinor','priceMinor','lowStockThresholdScaled','active','createdAt'] as const
        record(expected,[...productKeys])
        const currentResult = getProduct(expected.id)
        if (!currentResult.ok) fail(currentResult.code)
        const current = currentResult.data
        if (!Array.isArray(expected.variants) || expected.variants.length > 100) fail('INVALID_INPUT')
        for (const v of expected.variants) record(v,[...variantKeys])
        if (productKeys.some(k => k !== 'variants' && expected[k] !== current[k]) ||
            expected.variants.length !== current.variants.length || current.variants.some(v => {
              const e = expected.variants.find(x => x.id === v.id)
              return !e || variantKeys.some(k => e[k] !== v[k])
            })) fail('STALE_RECORD')
        record(values,['nameAr','nameEn','categoryId','kind','variants'])
        const ar = nullable(values.nameAr), en = nullable(values.nameEn)
        if (!ar && !en) fail('INVALID_INPUT')
        const {categoryId,kind,variants} = values
        if (categoryId !== null) {
          if (!integer(categoryId,1)) fail('INVALID_INPUT')
          const category = db.prepare('SELECT is_active FROM categories WHERE id=?').get(categoryId)
          if (!category) fail('NOT_FOUND')
          if (category.is_active !== 1 && (current.active || categoryId !== current.categoryId)) fail('INACTIVE')
        }
        if (!Array.isArray(variants) || variants.length < 1 || variants.length > 100 ||
            (kind !== 'simple' && kind !== 'variable') || (kind === 'simple' && variants.length !== 1)) fail('INVALID_INPUT')
        const seen = new Set<number>()
        db.prepare('UPDATE products SET name_ar=?,name_en=?,category_id=? WHERE id=?').run(ar,en,categoryId,current.id)
        for (const v of variants) {
          if (!v || typeof v !== 'object') fail('INVALID_INPUT')
          const existing = Object.hasOwn(v,'id')
          const fields = ['nameAr','nameEn','sku','barcode','costMinor','priceMinor','lowStockThresholdScaled']
          record(v,[...fields,existing?'id':'unitId'],existing?[]:['openingQuantityScaled'])
          const va = nullable(v.nameAr), ve = nullable(v.nameEn)
          if (kind === 'simple' ? va !== null || ve !== null : !va && !ve) fail('INVALID_INPUT')
          const {costMinor,priceMinor,lowStockThresholdScaled} = v
          if (!integer(costMinor) || !integer(priceMinor) || !integer(lowStockThresholdScaled)) fail('INVALID_INPUT')
          const old = existing ? current.variants.find(x => x.id === v.id) : undefined
          if (existing && (!integer(v.id,1) || !old || seen.has(v.id))) fail('INVALID_INPUT')
          if (old) seen.add(old.id)
          let sku = clean(v.sku)
          if (!sku && old) fail('INVALID_INPUT')
          if (!sku) { do { sku = 'SKU-' + randomUUID().toUpperCase() } while (db.prepare('SELECT id FROM product_variants WHERE sku=?').get(sku)) }
          const barcode = nullable(v.barcode)
          if (db.prepare('SELECT id FROM product_variants WHERE sku=? AND id<>?').get(sku,old?.id ?? 0)) fail('DUPLICATE_SKU')
          if (barcode !== null && db.prepare('SELECT id FROM product_variants WHERE barcode=? AND id<>?').get(barcode,old?.id ?? 0)) fail('DUPLICATE_BARCODE')
          if (old) {
            db.prepare('UPDATE product_variants SET name_ar=?,name_en=?,sku=?,barcode=?,cost_minor=?,price_minor=?,low_stock_threshold_scaled=? WHERE id=?').run(va,ve,sku,barcode,costMinor,priceMinor,lowStockThresholdScaled,old.id)
          } else {
            if (!current.active) fail('INACTIVE')
            const unitId = v.unitId, opening = v.openingQuantityScaled === undefined ? 0 : v.openingQuantityScaled
            if (!integer(unitId,1) || !integer(opening)) fail('INVALID_INPUT')
            const unit = db.prepare('SELECT is_active FROM units WHERE id=?').get(unitId)
            if (!unit) fail('NOT_FOUND')
            if (unit.is_active !== 1) fail('INACTIVE')
            const row = db.prepare('INSERT INTO product_variants(product_id,unit_id,name_ar,name_en,sku,barcode,cost_minor,price_minor,low_stock_threshold_scaled) VALUES(?,?,?,?,?,?,?,?,?) RETURNING id').get(current.id,unitId,va,ve,sku,barcode,costMinor,priceMinor,lowStockThresholdScaled)
            if (!row || !integer(row.id,1)) fail('FAILED')
            if (opening > 0) db.prepare("INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled) VALUES(?,?,'opening',?)").run(row.id,actorId,opening)
          }
        }
        if (seen.size !== current.variants.length) fail('INVALID_INPUT')
        const result = getProduct(current.id)
        if (!result.ok) fail(result.code)
        db.exec('COMMIT')
        return result.data
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK')
        throw error
      }
    })
  }
  // Archive all variants with the parent; restore explicitly after validating dependencies.
  function changeActive(input: SetActiveInput, actorId: number, variantOnly: boolean): CatalogResult<ProductDetail> {
    return read(() => {
      if (db.isTransaction) fail('BUSY')
      db.exec('BEGIN IMMEDIATE')
      try {
        if (authorizeWrite() !== true) { db.exec('COMMIT'); fail('FORBIDDEN') }
        if (!integer(actorId,1) ||
            !db.prepare('SELECT id FROM users WHERE id=? AND is_active=1').get(actorId)) fail('FORBIDDEN')
        record(input,['id','active'])
        if (!integer(input.id,1) || typeof input.active !== 'boolean') fail('INVALID_INPUT')
        const selected = variantOnly ? getVariant(input.id) : null
        if (selected && !selected.ok) fail(selected.code)
        const result = getProduct(selected?.data.productId ?? input.id)
        if (!result.ok) fail(result.code)
        const product = result.data
        const targets = variantOnly ? product.variants.filter(v => v.id === input.id) : product.variants
        if (!targets.length) fail('NOT_FOUND')
        if (input.active) {
          if (variantOnly && !product.active) fail('INACTIVE')
          if (product.categoryId !== null && !db.prepare('SELECT id FROM categories WHERE id=? AND is_active=1').get(product.categoryId)) fail('INACTIVE')
          for (const v of targets.filter(v => variantOnly || !product.active || v.active)) {
            if (!db.prepare('SELECT id FROM units WHERE id=? AND is_active=1').get(v.unitId)) fail('INACTIVE')
          }
        } else {
          for (const v of targets) {
            const balance = getInventoryBalance(v.id)
            if (!balance.ok) fail(balance.code)
            if (balance.data.quantityScaled !== 0) fail('NONZERO_STOCK')
          }
          if (variantOnly && product.active && !product.variants.some(v => v.id !== input.id && v.active)) fail('IN_USE')
        }
        if (!variantOnly) {
          // An already active parent must not implicitly restore archived variants.
          if (product.active !== input.active || !input.active) {
            db.prepare('UPDATE products SET is_active=? WHERE id=?').run(Number(input.active),product.id)
            db.prepare('UPDATE product_variants SET is_active=? WHERE product_id=?').run(Number(input.active),product.id)
          }
        } else {
          db.prepare('UPDATE product_variants SET is_active=? WHERE id=?').run(Number(input.active),input.id)
        }
        const updated = getProduct(product.id)
        if (!updated.ok) fail(updated.code)
        db.exec('COMMIT')
        return updated.data
      } catch (error) {
        if (db.isTransaction) db.exec('ROLLBACK')
        throw error
      }
    })
  }
  function setProductActive(input: SetActiveInput, actorId: number): CatalogResult<ProductDetail> {
    return changeActive(input,actorId,false)
  }
  function setVariantActive(input: SetActiveInput, actorId: number): CatalogResult<ProductDetail> {
    return changeActive(input,actorId,true)
  }
  // The checkout query never selects costs, thresholds or exact quantities.
  function lookup(input: LookupInput): CatalogResult<Page<CheckoutItem>> {
    return read(() => {
      record(input, ['mode'], ['sku','barcode','search','limit','offset'])
      let predicate: string
      let params: string[]
      let limit = 1, offset = 0
      if (input.mode === 'search') {
        record(input, ['mode','search'], ['limit','offset'])
        const q = clean(input.search)
        limit = input.limit === undefined ? 25 : input.limit
        offset = input.offset === undefined ? 0 : input.offset
        if (!q || !integer(limit, 1) || limit > 100 || !integer(offset)) fail('INVALID_INPUT')
        predicate = `(instr(p.name_ar,?) OR instr(lower(p.name_en),lower(?))
          OR instr(v.name_ar,?) OR instr(lower(v.name_en),lower(?))
          OR instr(lower(v.sku),lower(?)) OR instr(v.barcode,?))`
        params = [q,q,q,q,q,q]
      } else if (input.mode === 'sku' || input.mode === 'barcode') {
        record(input, ['mode',input.mode])
        const code = clean(input.mode === 'sku' ? input.sku : input.barcode)
        if (!code) fail('INVALID_INPUT')
        predicate = input.mode === 'sku' ? 'v.sku=?' : 'v.barcode=?'
        params = [code]
      } else fail('INVALID_INPUT')

      const rows = db.prepare(`
        SELECT v.id, p.name_ar AS pa, p.name_en AS pe, v.name_ar AS va, v.name_en AS ve,
               v.sku, v.barcode, v.price_minor, u.code, u.name_ar, u.name_en, u.decimal_places,
               (SELECT coalesce(sum(m.quantity_change_scaled),0)>0
                  FROM stock_movements m WHERE m.variant_id=v.id) AS available
        FROM product_variants v
        JOIN products p ON p.id=v.product_id
        JOIN units u ON u.id=v.unit_id
        LEFT JOIN categories c ON c.id=p.category_id
        WHERE p.is_active=1 AND v.is_active=1 AND u.is_active=1
          AND (p.category_id IS NULL OR c.is_active=1) AND ${predicate}
        ORDER BY coalesce(p.name_ar,p.name_en) COLLATE NOCASE,p.id,v.id
        LIMIT ? OFFSET ?`).all(...params,limit+1,offset)
      const items = rows.slice(0,limit).map((r): CheckoutItem => {
        const dp = r.decimal_places
        if (dp !== 0 && dp !== 1 && dp !== 2 && dp !== 3) fail('FAILED')
        return {
          variantId: number(r.id,1),
          productName: r.pa === null ? {nameAr:null,nameEn:text(r.pe)}
            : {nameAr:text(r.pa),nameEn:optionalText(r.pe)},
          variantName: r.va === null ? {nameAr:null,nameEn:optionalText(r.ve)}
            : {nameAr:text(r.va),nameEn:optionalText(r.ve)},
          sku: text(r.sku), barcode: optionalText(r.barcode), priceMinor: number(r.price_minor),
          unit: {code:text(r.code),nameAr:text(r.name_ar),nameEn:text(r.name_en),decimalPlaces:dp},
          available: flag(r.available)
        }
      })
      return {items,more:rows.length>limit}
    })
  }
  return {lookup,createProduct,saveProduct,listProducts,getProduct,getVariant,getInventoryBalance,setProductActive,setVariantActive}
}
