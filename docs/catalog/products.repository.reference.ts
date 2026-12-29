import type { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'

type Names = { nameAr?: string | null; nameEn?: string | null }
type Variant = Names & { unitId: number; sku?: string; barcode?: string | null; costMinor: number; priceMinor: number; openingStockScaled: number; lowStockThresholdScaled?: number }
export type CreateProduct = Names & { categoryId?: number | null; kind: 'simple' | 'variable'; variants: Variant[] }
const clean = (v?: string | null) => v?.trim() || null
function integer(v: number, label: string, min = 0): number {
  if (!Number.isSafeInteger(v) || v < min) throw new Error(`Invalid ${label}`)
  return v
}
export function createProduct(db: DatabaseSync, input: CreateProduct, actorId: number) {
  integer(actorId, 'actor', 1)
  const ar = clean(input.nameAr), en = clean(input.nameEn)
  if (!ar && !en) throw new Error('Product name required')
  if (!['simple', 'variable'].includes(input.kind) || !input.variants.length || (input.kind === 'simple' && input.variants.length !== 1)) throw new Error('Invalid product shape')
  const seen = new Set<string>()
  const variants = input.variants.map(v => {
    const a = clean(v.nameAr), e = clean(v.nameEn)
    if (input.kind === 'simple' ? !!(a || e) : !(a || e)) throw new Error('Invalid variant name')
    const key = JSON.stringify([a, e?.toLowerCase() ?? null])
    if (seen.has(key)) throw new Error('Duplicate variant name')
    seen.add(key)
    return { ...v, a, e, sku: clean(v.sku) ?? `SKU-${randomUUID().toUpperCase()}`, barcode: clean(v.barcode), unitId: integer(v.unitId, 'unit', 1), costMinor: integer(v.costMinor, 'cost'), priceMinor: integer(v.priceMinor, 'price'), openingStockScaled: integer(v.openingStockScaled, 'opening stock'), threshold: integer(v.lowStockThresholdScaled ?? 0, 'threshold') }
  })
  db.exec('BEGIN IMMEDIATE')
  try {
    const category = input.categoryId ?? null
    if (category !== null && !db.prepare('SELECT id FROM categories WHERE id=? AND is_active=1').get(integer(category, 'category', 1))) throw new Error('Inactive or missing category')
    const productId = db.prepare('INSERT INTO products(category_id,name_ar,name_en) VALUES(?,?,?)').run(category, ar, en).lastInsertRowid
    const variantIds = variants.map(v => {
      if (!db.prepare('SELECT id FROM units WHERE id=? AND is_active=1').get(v.unitId)) throw new Error('Inactive or missing unit')
      const id = db.prepare('INSERT INTO product_variants(product_id,unit_id,name_ar,name_en,sku,barcode,cost_minor,price_minor,low_stock_threshold_scaled) VALUES(?,?,?,?,?,?,?,?,?)').run(productId,v.unitId,v.a,v.e,v.sku,v.barcode,v.costMinor,v.priceMinor,v.threshold).lastInsertRowid
      if (v.openingStockScaled > 0) db.prepare("INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled) VALUES(?,?,'opening',?)").run(id,actorId,v.openingStockScaled)
      return id
    })
    db.exec('COMMIT')
    return { productId, variantIds }
  } catch (error) { db.exec('ROLLBACK'); throw error }
}
