// Shared, type-only contracts. Main validates untrusted values even when TS accepts them.
// IDs are positive safe integers. Money is per whole unit in minor currency units.
// Scaled quantities use 10 ** decimalPlaces. No floating-point amounts cross IPC.
export type DecimalPlaces = 0 | 1 | 2 | 3
export type CatalogName =
  | { nameAr: string; nameEn: string | null }
  | { nameAr: null; nameEn: string }
export type Unnamed = { nameAr: null; nameEn: null }
export type VariantName = CatalogName | Unnamed

export type OperationError =
  | 'FORBIDDEN'
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'INACTIVE'
  | 'STALE_RECORD'
  | 'BUSY'
  | 'FAILED'

export type OperationResult<T, E extends string = OperationError> =
  | { ok: true; data: T }
  | { ok: false; code: E }

export type CatalogError =
  | OperationError
  | 'DUPLICATE_NAME'
  | 'DUPLICATE_UNIT_CODE'
  | 'DUPLICATE_SKU'
  | 'DUPLICATE_BARCODE'
  | 'IDENTIFIER_CONFLICT'
  | 'IN_USE'
  | 'NONZERO_STOCK'
  | 'INVALID_PRECISION'

export type CatalogResult<T> = OperationResult<T, CatalogError>
export interface Page<T> {
  items: readonly T[]
  more: boolean
}

// Main bounds list sizes and always applies a stable sort with an ID tie-breaker.
export interface PageRequest {
  offset?: number
  limit?: number
}
export interface CatalogFilter extends PageRequest {
  search?: string
  active?: boolean
}
export interface ProductFilter extends CatalogFilter {
  categoryId?: number | null // null means uncategorized, omitted means any
}

export type Category = CatalogName & { id: number; active: boolean }
export interface UnitNames {
  nameAr: string
  nameEn: string
}
export interface UnitSpec extends UnitNames {
  code: string
  decimalPlaces: DecimalPlaces
}
export interface MeasurementUnit extends UnitSpec {
  id: number
  active: boolean
}

// Compare expected with persisted state inside the write transaction.
// Only the server assigns identities and activation defaults.
export type SaveCategoryInput =
  | { mode: 'create'; values: CatalogName }
  | { mode: 'edit'; expected: Category; values: CatalogName }
export type SaveUnitInput =
  | { mode: 'create'; values: UnitSpec }
  | { mode: 'edit'; expected: MeasurementUnit; values: UnitNames }
export interface SetActiveInput {
  id: number
  active: boolean
}

export interface VariantFields {
  sku: string
  barcode: string | null // text preserves leading zeros
  costMinor: number
  priceMinor: number
  lowStockThresholdScaled: number
}
export type ProductVariant = VariantFields & VariantName & {
  id: number
  productId: number
  unitId: number
  active: boolean
  createdAt: string
}
export type ProductFields = CatalogName & { categoryId: number | null }
export type Product = ProductFields & {
  id: number
  active: boolean
  createdAt: string
}
export type ProductDetail = Product & {
  variants: readonly [ProductVariant, ...ProductVariant[]]
}

// Zero opening quantity generates no movement. Existing variants keep their unit.
export interface NewVariant extends VariantFields {
  id?: never
  unitId: number
  openingQuantityScaled?: number
}
export interface EditVariant extends VariantFields {
  id: number
  unitId?: never
  openingQuantityScaled?: never
}
export type ProductDraft<V extends NewVariant | EditVariant> = ProductFields & (
  | { kind: 'simple'; variants: readonly [V & Unnamed] }
  | { kind: 'variable'; variants: readonly [V & CatalogName, ...(V & CatalogName)[]] }
)
// Edits include every persisted variant exactly once. Archive via setVariantActive.
// Main verifies ownership and compares the full snapshot, never trusting its contents.
export type SaveProductInput =
  | { mode: 'create'; values: ProductDraft<NewVariant> }
  | { mode: 'edit'; expected: ProductDetail; values: ProductDraft<NewVariant | EditVariant> }

export type LookupInput =
  | { mode: 'barcode'; barcode: string }
  | { mode: 'sku'; sku: string }
  | ({ mode: 'search'; search: string } & PageRequest)

// Explicit POS projection. Main must construct this allowlist without spreading DB rows.
export interface CheckoutItem {
  variantId: number
  productName: CatalogName
  variantName: VariantName
  sku: string
  barcode: string | null
  priceMinor: number
  unit: UnitSpec
  available: boolean
}

export interface CatalogBridge {
  lookup(input: LookupInput): Promise<CatalogResult<Page<CheckoutItem>>>
  listCategories(filter?: CatalogFilter): Promise<CatalogResult<Page<Category>>>
  saveCategory(input: SaveCategoryInput): Promise<CatalogResult<Category>>
  setCategoryActive(input: SetActiveInput): Promise<CatalogResult<Category>>
  listUnits(filter?: CatalogFilter): Promise<CatalogResult<Page<MeasurementUnit>>>
  saveUnit(input: SaveUnitInput): Promise<CatalogResult<MeasurementUnit>>
  setUnitActive(input: SetActiveInput): Promise<CatalogResult<MeasurementUnit>>
  listProducts(filter?: ProductFilter): Promise<CatalogResult<Page<Product>>>
  getProduct(id: number): Promise<CatalogResult<ProductDetail>>
  saveProduct(input: SaveProductInput): Promise<CatalogResult<ProductDetail>>
  setProductActive(input: SetActiveInput): Promise<CatalogResult<ProductDetail>>
  setVariantActive(input: SetActiveInput): Promise<CatalogResult<ProductDetail>>
}

// Internal inventory projection; not exposed through IPC in this step.
export interface InventoryBalance {
  variantId: number
  sku: string
  unitCode: string
  decimalPlaces: DecimalPlaces
  quantityScaled: number
  lowStockThresholdScaled: number
  isLowStock: boolean
}
