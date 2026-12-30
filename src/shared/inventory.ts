import type {
  CatalogName,
  OperationError,
  OperationResult,
  Page,
  PageRequest,
  UnitSpec,
  VariantName
} from './catalog'

// These are persisted ledger values from migration 005, not writable IPC commands.
export type MovementType =
  | 'opening'
  | 'purchase'
  | 'customer_return'
  | 'sale'
  | 'supplier_return'
  | 'damage'
  | 'adjustment'

export interface StockMovement {
  id: number
  variantId: number
  userId: number
  movementType: MovementType
  quantityChangeScaled: number // signed, nonzero
  notes: string | null
  createdAt: string
}

export interface StockBalance {
  variantId: number
  productId: number
  productName: CatalogName
  variantName: VariantName
  sku: string
  barcode: string | null
  unit: UnitSpec
  active: boolean // effective product, variant and unit status
  quantityScaled: number
  lowStockThresholdScaled: number
  isLowStock: boolean // includes zero, as in inventory_balances
  latestMovementId: number | null // null only if the variant has no history
}

export interface BalanceFilter extends PageRequest {
  search?: string
  categoryId?: number | null
  active?: boolean
  stock?: 'out' | 'low' | 'normal' // zero, positive at/below threshold, above threshold
}
export interface HistoryFilter {
  variantId: number
  movementType?: MovementType
  beforeId?: number // exclusive cursor, newest IDs first
  limit?: number
}

// Main derives actor and signed movement from the action. Magnitudes must be positive.
export interface OpeningInput {
  variantId: number
  quantityScaled: number
  notes: string // required reason for a direct opening
}
export interface ReceiveStockInput {
  variantId: number
  quantityScaled: number
  reason: string // manual receipt becomes a positive adjustment
}
export interface DamageInput {
  variantId: number
  quantityScaled: number
  reason: string
}
export interface ReconcileCountInput {
  variantId: number
  countedQuantityScaled: number // absolute count, zero allowed
  expectedLatestMovementId: number | null
  reason: string
}
export interface StockChange {
  movement: StockMovement
  balance: StockBalance
}
export type InventoryError =
  | OperationError
  | 'INVALID_QUANTITY'
  | 'REASON_REQUIRED'
  | 'OPENING_NOT_FIRST'
  | 'INSUFFICIENT_STOCK'
  | 'STALE_STOCK'
  | 'NO_CHANGE'
export type InventoryResult<T> = OperationResult<T, InventoryError>

export interface InventoryBridge {
  listBalances(filter?: BalanceFilter): Promise<InventoryResult<Page<StockBalance>>>
  getHistory(filter: HistoryFilter): Promise<InventoryResult<Page<StockMovement>>>
  recordOpening(input: OpeningInput): Promise<InventoryResult<StockChange>>
  receiveStock(input: ReceiveStockInput): Promise<InventoryResult<StockChange>>
  recordDamage(input: DamageInput): Promise<InventoryResult<StockChange>>
  reconcileCount(input: ReconcileCountInput): Promise<InventoryResult<StockChange>>
}
