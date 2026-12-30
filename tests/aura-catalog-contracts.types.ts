// Compile only. Every @ts-expect-error must actually fail for this suite to pass.
import type {
  CatalogBridge, CatalogName, CheckoutItem, EditVariant, MeasurementUnit,
  NewVariant, ProductDraft, ProductDetail, UnitSpec
} from '../src/shared/catalog'
import type { InventoryBridge, MovementType, StockBalance } from '../src/shared/inventory'

declare const catalog: CatalogBridge
declare const inventory: InventoryBridge
declare const persisted: ProductDetail
declare const balance: StockBalance

const names = { nameAr: 'سوار', nameEn: null }
const product = { ...names, categoryId: null }
const unnamed = { nameAr: null, nameEn: null }
const piece: MeasurementUnit = {
  id: 1, code: 'pcs', nameAr: 'قطعة', nameEn: 'Piece', decimalPlaces: 0, active: true
}
const variant: NewVariant = {
  sku: 'BR-G', barcode: '000001', costMinor: 8000, priceMinor: 12500,
  unitId: piece.id, lowStockThresholdScaled: 5, openingQuantityScaled: 6
}
const gold = { ...variant, nameAr: 'ذهبي', nameEn: 'Gold' }
const silver = { ...variant, sku: 'BR-S', barcode: null, nameAr: null, nameEn: 'Silver' }
catalog.saveCategory({ mode: 'create', values: names })
catalog.saveUnit({ mode: 'create', values: { code: 'kg', nameAr: 'كيلوجرام', nameEn: 'kg', decimalPlaces: 3 } })
catalog.saveProduct({ mode: 'create', values: {
  ...product, kind: 'simple', variants: [{ ...variant, ...unnamed }]
}})
catalog.saveProduct({ mode: 'create', values: {
  ...product, kind: 'variable', variants: [gold, silver]
}})
const edit = { id: 4, sku: 'BR-G', barcode: null, costMinor: 8000,
  priceMinor: 13000, lowStockThresholdScaled: 3, nameAr: 'ذهبي', nameEn: 'Gold' }
catalog.saveProduct({ mode: 'edit', expected: persisted,
  values: { ...product, kind: 'variable', variants: [edit, silver] } })

// @ts-expect-error a product or category needs at least one name
const missing: CatalogName = unnamed
// @ts-expect-error precision is limited to three places
const precision: UnitSpec = { ...piece, decimalPlaces: 4 }
// @ts-expect-error edit cannot change precision
catalog.saveUnit({ mode: 'edit', expected: piece, values: { nameAr: 'قطعة', nameEn: 'Piece', decimalPlaces: 1 } })
// @ts-expect-error a barcode must preserve leading zeros
catalog.lookup({ mode: 'barcode', barcode: 123 })
// @ts-expect-error simple items have exactly one unnamed variant
const badSimple: ProductDraft<NewVariant> = { ...product, kind: 'simple', variants: [gold] }
// @ts-expect-error never save an empty product
const empty: ProductDraft<NewVariant> = { ...product, kind: 'variable', variants: [] }
// @ts-expect-error a named product cannot include an unnamed row
const mixed: ProductDraft<NewVariant> = { ...product, kind: 'variable', variants: [gold, { ...variant, ...unnamed }] }
// @ts-expect-error existing unit is immutable
const changed: EditVariant = { ...edit, unitId: 5 }
// @ts-expect-error stock is managed through inventory after creation
const reopened: EditVariant = { ...edit, openingQuantityScaled: 2 }
// @ts-expect-error edits must supply the original snapshot
catalog.saveProduct({ mode: 'edit', values: { ...product, kind: 'variable', variants: [edit] } })

type Assert<T extends true> = T
type Exact<A,B> = [A,B] extends [B,A] ? true : false
type PublicKeys = Assert<Exact<keyof CheckoutItem,
  'variantId' | 'productName' | 'variantName' | 'sku' | 'barcode' | 'priceMinor' | 'unit' | 'available'>>
type LedgerTypes = Assert<Exact<MovementType,
  'opening' | 'purchase' | 'customer_return' | 'sale' | 'supplier_return' | 'damage' | 'adjustment'>>
type Methods = Assert<Exact<keyof InventoryBridge,
  'listBalances' | 'getHistory' | 'recordOpening' | 'receiveStock' | 'recordDamage' | 'reconcileCount'>>

async function readCheckout(): Promise<void> {
  const reply = await catalog.lookup({ mode: 'barcode', barcode: '000001' })
  if (!reply.ok) {
    void reply.code
    // @ts-expect-error failed results have no data
    void reply.data
    return
  }
  const item = reply.data.items[0]
  void item.priceMinor
  // @ts-expect-error cashier lookup must omit costs
  void item.costMinor
  // @ts-expect-error cashier lookup must omit exact stock
  void item.quantityScaled
}
inventory.recordOpening({ variantId: 1, notes: "Initial count", quantityScaled: 1250 })
inventory.receiveStock({ variantId: 1, quantityScaled: 20, reason: 'Delivery' })
inventory.recordDamage({ variantId: 1, quantityScaled: 1, reason: 'Broken clasp' })
inventory.reconcileCount({ variantId: 1, countedQuantityScaled: 0,
  expectedLatestMovementId: balance.latestMovementId, reason: 'Physical count' })
inventory.getHistory({ variantId: 1, movementType: 'sale', beforeId: 10 })
// @ts-expect-error no actor supplied by renderer
inventory.recordOpening({ variantId: 1, notes: "Initial count", quantityScaled: 1, userId: 3 })
// @ts-expect-error manual entry cannot impersonate a supplier purchase
inventory.receiveStock({ variantId: 1, quantityScaled: 2, reason: 'Receipt', movementType: 'purchase' })
// @ts-expect-error damage needs a reason
inventory.recordDamage({ variantId: 1, quantityScaled: 1 })
// @ts-expect-error count must include last observed ledger ID or explicit null
inventory.reconcileCount({ variantId: 1, countedQuantityScaled: 4, reason: 'Count' })
