import type { DatabaseSync } from 'node:sqlite'
import type { PermissionService } from '../services/permissionService'
import type { SaleCart, SaleQuote, SaleResult } from '../../shared/sales'
import { createCustomerReads } from './customerReads.ts'
import { createSalesCartRepository } from './salesCartRepository.ts'

// Trusted synchronous invoice writer only. Never expose this callback through IPC.
// It must use this same connection and leave transaction ownership to the guard.
export interface LockedCheckout {
  readonly actorId: number
  readonly quote: SaleQuote
  readonly movementIds: readonly number[] // in quote order
}
type Writer<T extends { saleId: number }> = (checkout: LockedCheckout) => SaleResult<T>

export function withCheckoutStock<T extends { saleId: number }>(
  db: DatabaseSync, permissions: PermissionService, cart: SaleCart,
  expectedTotalMinor: number, writeInvoice: Writer<T>, expectedBalanceMinor = 0
): SaleResult<T> {
  try {
    const actor = permissions.requirePermission('sales.create')
    if (!actor || !Number.isSafeInteger(actor.id) || actor.id < 1 ||
        permissions.requirePermission('products.lookup') !== actor) return {ok:false,code:'FORBIDDEN'}
    if (!Number.isSafeInteger(expectedTotalMinor) || expectedTotalMinor < 0 ||
        typeof writeInvoice !== 'function') return {ok:false,code:'INVALID_INPUT'}
    if (db.isTransaction) return {ok:false,code:'BUSY'}
    db.exec('BEGIN IMMEDIATE')
    try {
      const allowed = actor.role === 'admin' || actor.role === 'manager'
      // Recheck live permissions after any wait for the writer lock.
      let authorized = false
      try {
        authorized = permissions.requirePermission('sales.create') === actor &&
          permissions.requirePermission('products.lookup') === actor &&
          (!allowed || permissions.requirePermission('sales.discount') === actor)
      } catch { authorized = false }
      if (!authorized) {
        db.exec('COMMIT') // Preserve only pre-mutation session audit events.
        return {ok:false,code:'FORBIDDEN'}
      }
      const result = createSalesCartRepository(db).quoteInsideCheckout(cart,allowed)
      if (!result.ok) return result
      const {quote,remaining} = result.data
      if (quote.customerId !== null && permissions.requirePermission('customers.lookup') !== actor) {
        return {ok:false,code:'FORBIDDEN'}
      }
      if (quote.totalMinor !== expectedTotalMinor) return {ok:false,code:'TOTAL_CHANGED'}
      // Only the trusted payment planner supplies this amount. Default to a fully paid sale.
      if (!Number.isSafeInteger(expectedBalanceMinor) || expectedBalanceMinor < 0 ||
          expectedBalanceMinor > quote.totalMinor) return {ok:false,code:'INVALID_PAYMENT'}
      if (permissions.requireCheckout(expectedBalanceMinor,quote.customerId) !== actor) {
        return {ok:false,code:'FORBIDDEN'}
      }
      const customers = createCustomerReads(db)
      const before = quote.customerId === null ? null : customers.getCustomerBalance(quote.customerId)
      if (before && !before.ok) return {ok:false,code:before.code === 'BUSY' ? 'BUSY' : 'FAILED'}
      if (before && !Number.isSafeInteger(before.data.owedMinor + expectedBalanceMinor)) {
        return {ok:false,code:'AMOUNT_OVERFLOW'}
      }
      const last = db.prepare('SELECT coalesce(max(id),0) AS id FROM sales').get()?.id
      if (typeof last !== 'number') return {ok:false,code:'FAILED'}
      const deduct = db.prepare(`INSERT INTO stock_movements
        (variant_id,user_id,movement_type,quantity_change_scaled)
        SELECT ?,?,'sale',-? WHERE
        (SELECT coalesce(sum(quantity_change_scaled),0) FROM stock_movements WHERE variant_id=?) >= ?
        RETURNING id`)
      const ids: number[] = []
      for (const line of quote.lines) {
        const q = line.quantityScaled
        const row = deduct.get(line.variantId,actor.id,q,line.variantId,q)
        if (!row) return {ok:false,code:'INSUFFICIENT_STOCK'}
        if (typeof row.id !== 'number' || !Number.isSafeInteger(row.id)) return {ok:false,code:'FAILED'}
        ids.push(row.id)
        Object.freeze(line)
      }
      Object.freeze(quote.lines)
      const posted = writeInvoice({actorId:actor.id,quote:Object.freeze(quote),movementIds:Object.freeze(ids)})
      if (posted.ok === false) return posted
      if (posted.ok !== true || !db.isTransaction) return {ok:false,code:'FAILED'}
      const id = posted.data.saleId
      if (!Number.isSafeInteger(id) || id <= last) return {ok:false,code:'FAILED'}
      const sale = db.prepare(`SELECT s.user_id,s.customer_id,b.net_minor,b.balance_minor
        FROM sales s JOIN sale_balances b ON b.sale_id=s.id WHERE s.id=?`).get(id)
      if (!sale || sale.user_id !== actor.id || sale.customer_id !== quote.customerId ||
          sale.net_minor !== quote.totalMinor || typeof sale.balance_minor !== 'number' ||
          !Number.isSafeInteger(sale.balance_minor) || sale.balance_minor < 0) return {ok:false,code:'FAILED'}
      if (sale.balance_minor !== expectedBalanceMinor) return {ok:false,code:'FAILED'}
      // Debt is derived from invoices. A pending refund must never fund a new purchase.
      if (before) {
        const prior = before.data
        const after = customers.getCustomerBalance(prior.customerId)
        if (!after.ok) return {ok:false,code:after.code === 'BUSY' ? 'BUSY' : 'FAILED'}
        if (after.data.owedMinor !== prior.owedMinor + sale.balance_minor ||
            after.data.refundDueMinor !== prior.refundDueMinor ||
            after.data.balanceMinor !== prior.balanceMinor + sale.balance_minor ||
            !db.prepare('SELECT 1 FROM customers WHERE id=? AND is_active=1').get(prior.customerId)) {
          return {ok:false,code:'FAILED'}
        }
      }
      const linked = db.prepare(`SELECT movement_id,variant_id,quantity_scaled,unit_price_minor,
        discount_minor,gross_minor,
        (SELECT sum(m.quantity_change_scaled) FROM stock_movements m
          WHERE m.variant_id=i.variant_id) AS final_stock
        FROM sale_items i WHERE sale_id=? ORDER BY movement_id`).all(id)
      if (linked.length !== ids.length || linked.some((row,i)=>{
        const line = quote.lines[i]
        return row.final_stock !== remaining[i] || row.movement_id !== ids[i] || row.variant_id !== line.variantId ||
          row.quantity_scaled !== line.quantityScaled || row.unit_price_minor !== line.unitPriceMinor ||
          row.discount_minor !== line.discountMinor || row.gross_minor !== line.grossMinor
      })) return {ok:false,code:'FAILED'}
      if (permissions.requireCheckout(sale.balance_minor,quote.customerId) !== actor ||
          permissions.requirePermission('products.lookup') !== actor ||
          (quote.discountMinor > 0 && permissions.requirePermission('sales.discount') !== actor) ||
          (quote.customerId !== null && permissions.requirePermission('customers.lookup') !== actor)) {
        return {ok:false,code:'FORBIDDEN'}
      }
      db.exec('COMMIT')
      return posted
    } finally {
      if (db.isTransaction) {
        try { db.exec('ROLLBACK') } catch (error) { db.close(); throw error }
      }
    }
  } catch (e) {
    if (e instanceof Error && 'errcode' in e && typeof e.errcode === 'number' &&
        [5,6].includes(e.errcode & 255)) return {ok:false,code:'BUSY'}
    if (e instanceof Error && (e.message === 'FORBIDDEN' || e.message === 'FEATURE_UNAVAILABLE')) return {ok:false,code:'FORBIDDEN'}
    if (e instanceof Error && e.message === 'CUSTOMER_REQUIRED') return {ok:false,code:'CUSTOMER_REQUIRED'}
    return {ok:false,code:'FAILED'}
  }
}
