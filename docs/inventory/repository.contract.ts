// Step 6.5.1. Compile-only main-process design. No runtime exports.
import type {
  BalanceFilter, DamageInput, HistoryFilter, InventoryBridge, InventoryResult,
  OpeningInput, ReceiveStockInput, ReconcileCountInput, StockBalance, StockChange, StockMovement
} from '../../src/shared/inventory'
import type { Page } from '../../src/shared/catalog'
import type { DatabaseSync } from 'node:sqlite'

// The service captures the session and actor, then constructs this context.
// Nothing here is accepted from a renderer or saved between requests.
export interface InventoryWriteContext {
  readonly actorId: number
  readonly reauthorize: () => boolean
}

export interface InventoryRepository {
  listBalances(filter?: BalanceFilter): InventoryResult<Page<StockBalance>>
  getHistory(filter: HistoryFilter): InventoryResult<Page<StockMovement>>
  recordOpening(input: OpeningInput, context: InventoryWriteContext): InventoryResult<StockChange>
  receiveStock(input: ReceiveStockInput, context: InventoryWriteContext): InventoryResult<StockChange>
  recordDamage(input: DamageInput, context: InventoryWriteContext): InventoryResult<StockChange>
  reconcileCount(input: ReconcileCountInput, context: InventoryWriteContext): InventoryResult<StockChange>
}

export type CreateInventoryRepository = (db: DatabaseSync) => InventoryRepository

// Guard against changes in command arguments, method names and response shapes.
type ReadKey = 'listBalances' | 'getHistory'
type FromBridge = {
  [K in keyof InventoryBridge]: (
    ...args: K extends ReadKey ? Parameters<InventoryBridge[K]>
      : [...Parameters<InventoryBridge[K]>, InventoryWriteContext]
  ) => Awaited<ReturnType<InventoryBridge[K]>>
}
type Equal<A,B> = (<T>() => T extends A ? 1 : 2) extends
  (<T>() => T extends B ? 1 : 2) ? true : false
type Assert<T extends true> = T
export type CheckMethods = Assert<Equal<keyof FromBridge, keyof InventoryRepository>>
export type CheckSignatures = {
  [K in keyof FromBridge]: Equal<FromBridge[K], InventoryRepository[K]>
}
export type CheckAll = Assert<Equal<CheckSignatures[keyof FromBridge], true>>
