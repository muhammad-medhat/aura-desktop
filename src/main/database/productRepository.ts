import { randomUUID } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import type { CatalogError, CatalogResult, NewVariant, ProductDraft, ProductDetail, ProductVariant, Product, ProductFilter, Page, InventoryBalance } from '../../shared/catalog'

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
  return {createProduct,listProducts,getProduct,getVariant,getInventoryBalance}
}
