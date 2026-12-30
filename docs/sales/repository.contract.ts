import type { DatabaseSync } from 'node:sqlite'
import type { SalesBridge, SaleCart, PostSaleInput, PricedLine } from '../../src/shared/sales'

// Trusted context constructed by main. Authorize the same session under lock.
export interface SaleContext {
  readonly actorId: number
  readonly reauthorize: (usesDiscount: boolean, customerId: number | null) => boolean
  readonly authorizeSettlement: (balanceMinor: number, customerId: number | null) => boolean
}
export type SalesRepository = {
  readonly [K in keyof SalesBridge]: (
    input: Parameters<SalesBridge[K]>[0], context: SaleContext
  ) => Awaited<ReturnType<SalesBridge[K]>>
}
export type CreateSalesRepository = (db: DatabaseSync) => SalesRepository
type Check<T extends true> = T
type Exact<T,K extends PropertyKey> = [keyof T] extends [K] ? [K] extends [keyof T] ? true : false : false
export type CartKeys = Check<Exact<SaleCart,'customerId'|'lines'|'discountMinor'>>
export type PostKeys = Check<Exact<PostSaleInput,keyof SaleCart|'payments'|'expectedTotalMinor'>>
export type PublicLine = Check<Exact<PricedLine,'variantId'|'sku'|'itemName'|'unitCode'|
  'quantityScaled'|'unitPriceMinor'|'grossMinor'|'discountMinor'|'totalMinor'>>
