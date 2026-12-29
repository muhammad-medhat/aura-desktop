import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import type { CatalogError, CatalogResult, NewVariant, ProductDraft, ProductDetail, ProductVariant } from '../../shared/catalog'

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
  return {createProduct}
}
