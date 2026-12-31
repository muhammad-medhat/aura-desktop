import type { DatabaseSync } from 'node:sqlite'
import type { PermissionService } from '../services/permissionService'
import type { SaleCart, SaleQuote, SaleResult } from '../../shared/sales'
import { withCheckoutStock } from './checkoutStock.ts'

interface Invoice extends SaleQuote {
  saleId: number
  invoiceNo: string
}

// Main-process settlement code only. It must write on this same connection,
// leave transaction ownership here and return the expected applied amount.
type Settle = (invoice: Readonly<Invoice>, actorId: number) => SaleResult<{ paidMinor: number }>

function positive(value: string | undefined): number | null {
  if (!value || !/^[0-9]{1,16}$/.test(value)) return null
  const n = Number(value)
  return Number.isSafeInteger(n) && n > 0 ? n : null
}

function allocate(db: DatabaseSync) {
  const rows = db.prepare(`SELECT key,value,instr(value,char(0)) AS nul FROM settings
    WHERE key IN ('invoice.sales_prefix','invoice.start_number','invoice.number_width','invoice.sales_next')`).all()
  const values = new Map<string,string>()
  for (const {key,value,nul} of rows) {
    if (typeof key !== 'string' || typeof value !== 'string' || nul !== 0) return null
    values.set(key,value)
  }
  const prefix = values.get('invoice.sales_prefix')
  const width = positive(values.get('invoice.number_width'))
  const start = positive(values.get('invoice.start_number'))
  const next = positive(values.get('invoice.sales_next') ?? '1')
  if (!prefix || prefix.trim() !== prefix || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(prefix) ||
      !width || width > 16 || !start || !next) return null

  const exists = db.prepare('SELECT 1 FROM sales WHERE invoice_no=? COLLATE NOCASE')
  let n = Math.max(start,next)
  for (let i=0; i<1000 && n<Number.MAX_SAFE_INTEGER; i++,n++) {
    const invoiceNo = prefix + String(n).padStart(width,'0')
    if (exists.get(invoiceNo)) continue
    const following = String(n+1)
    const write = db.prepare(`INSERT INTO settings(key,value) VALUES('invoice.sales_next',?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(following)
    if (write.changes !== 1) return null
    return {invoiceNo,following}
  }
  return null
}

export function createSalesInvoice(
  db: DatabaseSync, permissions: PermissionService, cart: SaleCart,
  expectedTotalMinor: number, settle: Settle, expectedBalanceMinor = 0
): SaleResult<Invoice> {
  return withCheckoutStock<Invoice>(db,permissions,cart,expectedTotalMinor,({actorId,quote,movementIds})=>{
    const number = allocate(db)
    if (!number) return {ok:false,code:'INVALID_INVOICE_SETTINGS'}
    const {invoiceNo,following} = number
    const header = db.prepare(`INSERT INTO sales(invoice_no,user_id,customer_id,customer_name)
      VALUES(?,?,?,(SELECT name FROM customers WHERE id=? AND is_active=1)) RETURNING id`)
      .get(invoiceNo,actorId,quote.customerId,quote.customerId)
    const saleId = header?.id
    if (typeof saleId !== 'number' || !Number.isSafeInteger(saleId) || saleId < 1) {
      return {ok:false,code:'FAILED'}
    }
    const insert = db.prepare(`INSERT INTO sale_items(sale_id,variant_id,movement_id,sku,item_name,
      unit_code,quantity_scaled,unit_price_minor,unit_cost_minor,gross_minor,discount_minor)
      SELECT ?,id,?,?,?,?,?,?,cost_minor,?,? FROM product_variants
      WHERE id=? AND cost_minor BETWEEN 0 AND 9007199254740991`)
    for (const [i,line] of quote.lines.entries()) {
      const result = insert.run(saleId,movementIds[i],line.sku,line.itemName,line.unitCode,
        line.quantityScaled,line.unitPriceMinor,line.grossMinor,line.discountMinor,line.variantId)
      if (result.changes !== 1) return {ok:false,code:'FAILED'}
    }
    const invoice = Object.freeze({...quote,saleId,invoiceNo})
    const payment = settle(invoice,actorId)
    if (payment.ok === false) return payment
    const paid = payment.data.paidMinor
    const stored = db.prepare(`SELECT invoice_no,paid_minor,
      (SELECT value FROM settings WHERE key='invoice.sales_next') AS following
      FROM sale_balances WHERE sale_id=?`).get(saleId)
    if (payment.ok !== true || !Number.isSafeInteger(paid) || paid < 0 || paid > quote.totalMinor ||
        stored?.invoice_no !== invoiceNo || stored.paid_minor !== paid || stored.following !== following) {
      return {ok:false,code:'FAILED'}
    }
    return {ok:true,data:invoice}
  },expectedBalanceMinor)
}
