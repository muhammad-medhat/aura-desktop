import type { DatabaseSync } from 'node:sqlite'
import type { PurchaseKey } from '../../shared/purchases'
import type { ReturnInvoice } from '../../shared/purchaseReturns'
import { PurchaseReadError, readPurchase } from './purchaseHistory.ts'

// Internal reader. The caller owns authorization and the SQLite snapshot.
export function readReturnInvoice(db: DatabaseSync, key: PurchaseKey): ReturnInvoice {
  if (!db.isTransaction) throw new PurchaseReadError('FAILED')
  const invoice = readPurchase(db, key)
  const supplier = db.prepare('SELECT is_active FROM suppliers WHERE id=?').get(invoice.supplierId)
  if (supplier?.is_active !== 0 && supplier?.is_active !== 1) throw new PurchaseReadError('FAILED')

  const stock = db.prepare('SELECT quantity_scaled FROM inventory_balances WHERE variant_id=?')
  const variants = new Set<number>()
  let remaining = 0, any = false, full = true, open = false
  const lines = invoice.lines.map(line => {
    // Posting enforces a single original per variant. Never count the same stock twice.
    if (variants.has(line.variantId)) throw new PurchaseReadError('FAILED')
    variants.add(line.variantId)
    const qty = stock.get(line.variantId)?.quantity_scaled
    if (typeof qty !== 'number' || !Number.isSafeInteger(qty) || qty < 0) throw new PurchaseReadError('FAILED')
    const maxReturnQuantityScaled = Math.min(qty, line.remainingQuantityScaled)
    const remainingMinor = line.totalMinor - line.returnedMinor
    if (remainingMinor < 0) throw new PurchaseReadError('FAILED')
    remaining += remainingMinor
    open ||= line.remainingQuantityScaled > 0
    any ||= maxReturnQuantityScaled > 0
    full &&= maxReturnQuantityScaled === line.remainingQuantityScaled
    return {...line, stockScaled:qty, maxReturnQuantityScaled, remainingMinor}
  })
  if (remaining !== invoice.netMinor) throw new PurchaseReadError('FAILED')
  return {...invoice, lines, supplierActive:supplier.is_active === 1,
    eligibility: !open ? 'FULLY_RETURNED' : !any ? 'NO_STOCK' : full ? 'FULL' : 'PARTIAL',
    pendingRefundMinor: Math.max(0, -invoice.balanceMinor),
    outstandingMinor: Math.max(0, invoice.balanceMinor)}
}
