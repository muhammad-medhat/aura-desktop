import type { DatabaseSync } from 'node:sqlite'
import type { PostedPurchase, PurchaseQuote, PurchaseResult } from '../../shared/purchases'

const safe = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

function allocate(db: DatabaseSync) {
  const values = new Map<string,string>()
  for (const {key,value,nul} of db.prepare(`SELECT key,value,instr(value,char(0)) nul FROM settings
      WHERE key IN ('invoice.purchases_prefix','invoice.start_number',
                    'invoice.number_width','invoice.purchases_next')`).all()) {
    if (typeof key !== 'string' || typeof value !== 'string' || nul !== 0) return null
    values.set(key,value)
  }
  function integer(value?: string) {
    if (!value || !/^[0-9]{1,16}$/.test(value)) return null
    const n = Number(value)
    return safe(n) && n > 0 ? n : null
  }
  const prefix = values.get('invoice.purchases_prefix')
  const width = integer(values.get('invoice.number_width'))
  const start = integer(values.get('invoice.start_number'))
  const next = integer(values.get('invoice.purchases_next') ?? '1')
  if (!prefix || prefix.trim() !== prefix || [...prefix].length > 100 ||
      /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(prefix) || !/[^\s\p{M}]/u.test(prefix) ||
      !width || width > 16 || !start || !next) return null
  const exists = db.prepare('SELECT 1 FROM purchases WHERE invoice_no=?')
  let n = Math.max(start,next)
  for (let i=0; i<1000 && n<Number.MAX_SAFE_INTEGER; i++,n++) {
    const invoiceNo = prefix + String(n).padStart(width,'0')
    if (exists.get(invoiceNo)) continue
    const following = String(n+1)
    const change = db.prepare(`INSERT INTO settings(key,value) VALUES('invoice.purchases_next',?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(following)
    if (change.changes !== 1) throw Error('Counter write failed')
    return {invoiceNo,following}
  }
  return null
}

// Internal only. The caller owns BEGIN IMMEDIATE and must roll back every failure.
export function insertPurchase(db: DatabaseSync, q: PurchaseQuote, actorId: number): PurchaseResult<PostedPurchase> {
  const failed = {ok:false,code:'FAILED'} as const
  if (!db.isTransaction || !q.lines.length) return failed
  const stock = db.prepare('SELECT quantity_scaled AS qty FROM inventory_balances WHERE variant_id=?')
  const expectedStock = new Map<number,number>()
  for (const line of q.lines) {
    const before = stock.get(line.variantId)?.qty
    if (!safe(before) || expectedStock.has(line.variantId)) return failed
    const after = before + line.quantityScaled
    if (!safe(after)) return {ok:false,code:'AMOUNT_OVERFLOW'}
    expectedStock.set(line.variantId,after)
  }
  const number = allocate(db)
  if (!number) return {ok:false,code:'INVALID_INVOICE_SETTINGS'}
  const {invoiceNo,following} = number
  const header = db.prepare(`INSERT INTO purchases(invoice_no,supplier_id,supplier_name,supplier_invoice_no,user_id)
    VALUES(?,?,?,?,?) RETURNING id`).get(invoiceNo,q.supplierId,q.supplierName,q.supplierInvoiceNo,actorId)
  const purchaseId = header?.id
  if (!safe(purchaseId) || !purchaseId) return failed

  const movement = db.prepare(`INSERT INTO stock_movements(variant_id,user_id,movement_type,quantity_change_scaled)
    VALUES(?,?,'purchase',?) RETURNING id`)
  const item = db.prepare(`INSERT INTO purchase_items(purchase_id,variant_id,movement_id,sku,item_name,unit_code,
    quantity_scaled,unit_cost_minor,gross_minor,discount_minor) VALUES(?,?,?,?,?,?,?,?,?,?) RETURNING id,total_minor`)
  for (const line of q.lines) {
    const movementId = movement.get(line.variantId,actorId,line.quantityScaled)?.id
    if (!safe(movementId) || !movementId) return failed
    const row = item.get(purchaseId,line.variantId,movementId,line.sku,line.itemName,line.unitCode,
      line.quantityScaled,line.unitCostMinor,line.grossMinor,line.discountMinor)
    if (!safe(row?.id) || !row.id || row.total_minor !== line.totalMinor) return failed
  }

  // Verify the final state after all line triggers, before the caller commits.
  for (const [id,qty] of expectedStock) if (stock.get(id)?.qty !== qty) return failed
  const saved = db.prepare(`SELECT p.user_id,p.supplier_id,p.supplier_name,p.supplier_invoice_no,
      p.invoice_no,b.net_minor,b.paid_minor,b.balance_minor,
      (SELECT count(*) FROM purchase_items WHERE purchase_id=p.id) line_count,
      (SELECT value FROM settings WHERE key='invoice.purchases_next') next_number
    FROM purchases p JOIN purchase_balances b ON b.purchase_id=p.id WHERE p.id=?`).get(purchaseId)
  if (!saved || saved.user_id !== actorId || saved.supplier_id !== q.supplierId ||
      saved.supplier_name !== q.supplierName || saved.supplier_invoice_no !== q.supplierInvoiceNo ||
      saved.invoice_no !== invoiceNo || saved.line_count !== q.lines.length ||
      saved.next_number !== following || saved.net_minor !== q.totalMinor ||
      saved.paid_minor !== 0 || saved.balance_minor !== q.totalMinor) return failed
  // Positive debts and pending refunds must remain separately representable.
  const account = db.prepare(`SELECT sum(max(balance_minor,0)) <= ? AND
    sum(max(-balance_minor,0)) <= ? AS within_limits FROM purchase_balances WHERE supplier_id=?`)
    .get(Number.MAX_SAFE_INTEGER,Number.MAX_SAFE_INTEGER,q.supplierId)
  if (account?.within_limits !== 1) return {ok:false,code:'AMOUNT_OVERFLOW'}
  return {ok:true,data:{...q,purchaseId,invoiceNo,paidMinor:0,balanceMinor:q.totalMinor}}
}
