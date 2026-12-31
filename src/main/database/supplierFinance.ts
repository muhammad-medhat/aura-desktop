import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { isProxy } from 'node:util/types'
import type { Page } from '../../shared/catalog'
import type {
  SupplierBalance, SupplierHistoryFilter, SupplierPurchase, SupplierResult
} from '../../shared/suppliers'

type Row = Record<string, SQLOutputValue>
const positive = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0

function amount(value: unknown, signed = false): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || (!signed && value < 0)) {
    throw Error('Invalid supplier amount')
  }
  return value
}

// Bound the invoice set before aggregating. Each child table contributes one row per invoice.
const invoices = `
  WITH selected AS MATERIALIZED (
    SELECT id,supplier_id,invoice_no,supplier_invoice_no,supplier_name,created_at
    FROM purchases WHERE supplier_id=? AND (? IS NULL OR id<?)
    ORDER BY id DESC LIMIT ?
  ), lines AS (
    SELECT i.purchase_id,
      sum(CASE WHEN original_item_id IS NULL THEN total_minor ELSE 0 END) purchased,
      sum(CASE WHEN original_item_id IS NOT NULL THEN total_minor ELSE 0 END) returned,
      count(CASE WHEN original_item_id IS NULL THEN 1 END) originals
    FROM selected p JOIN purchase_items i ON i.purchase_id=p.id GROUP BY i.purchase_id
  ), payments AS (
    SELECT f.purchase_id,
      sum(CASE WHEN direction='payment' THEN amount_minor ELSE 0 END) sent,
      sum(CASE WHEN direction='refund' THEN amount_minor ELSE 0 END) refunded,
      sum(CASE WHEN direction IN ('payment','refund') AND amount_minor>0 THEN 0 ELSE 1 END) invalid
    FROM selected p JOIN supplier_payments f ON f.purchase_id=p.id GROUP BY f.purchase_id
  )
  SELECT p.*,l.purchased,l.returned,l.originals,coalesce(f.sent,0) sent,
    coalesce(f.refunded,0) refunded,coalesce(f.invalid,0) invalid,
    b.net_minor,b.paid_minor,b.balance_minor
  FROM selected p LEFT JOIN lines l ON l.purchase_id=p.id
    LEFT JOIN payments f ON f.purchase_id=p.id
    LEFT JOIN purchase_balances b ON b.purchase_id=p.id AND b.supplier_id=p.supplier_id
      AND b.invoice_no=p.invoice_no
  ORDER BY p.id DESC`

function decode(row: Row, supplierId: number, previous: number | null): SupplierPurchase {
  const {id,supplier_name:supplierName,invoice_no:invoiceNo,supplier_invoice_no:supplierInvoiceNo,
    created_at:createdAt} = row
  if (!positive(id) || (previous !== null && id >= previous) || row.supplier_id !== supplierId ||
      typeof supplierName !== 'string' || !supplierName.trim() ||
      typeof invoiceNo !== 'string' || !invoiceNo.trim() ||
      (supplierInvoiceNo !== null && (typeof supplierInvoiceNo !== 'string' || !supplierInvoiceNo.trim())) ||
      typeof createdAt !== 'string' || !createdAt.trim() || !positive(row.originals) || row.invalid !== 0) {
    throw Error('Invalid purchase')
  }
  const purchasedMinor = amount(row.purchased)
  const returnedMinor = amount(row.returned)
  const sentMinor = amount(row.sent)
  const refundedMinor = amount(row.refunded)
  const netMinor = amount(row.net_minor)
  const paidMinor = amount(row.paid_minor)
  const balanceMinor = amount(row.balance_minor,true)
  if (purchasedMinor - returnedMinor !== netMinor || sentMinor - refundedMinor !== paidMinor ||
      netMinor - paidMinor !== balanceMinor || sentMinor > purchasedMinor) {
    throw Error('Inconsistent purchase')
  }
  return {id,supplierId,supplierName,invoiceNo,supplierInvoiceNo,createdAt,purchasedMinor,
    returnedMinor,sentMinor,refundedMinor,netMinor,paidMinor,balanceMinor}
}

function snapshot<T>(db:DatabaseSync, id:number, run:()=>T): SupplierResult<T> {
  db.exec('BEGIN')
  try {
    if (!db.prepare('SELECT 1 FROM suppliers WHERE id=?').get(id)) return {ok:false,code:'NOT_FOUND'}
    const data = run()
    db.exec('COMMIT')
    return {ok:true,data}
  } finally {
    if (db.isTransaction) db.exec('ROLLBACK')
  }
}

export function readBalance(db:DatabaseSync, supplierId:number):SupplierResult<SupplierBalance> {
  if (!positive(supplierId)) return {ok:false,code:'INVALID_INPUT'}
  return snapshot(db,supplierId,()=>{
    let owedMinor = 0, refundDueMinor = 0
    let previous: number | null = null
    for (const row of db.prepare(invoices).iterate(supplierId,null,null,-1)) {
      const purchase = decode(row,supplierId,previous)
      previous = purchase.id
      owedMinor = amount(owedMinor + Math.max(0,purchase.balanceMinor))
      refundDueMinor = amount(refundDueMinor + Math.max(0,-purchase.balanceMinor))
    }
    const totals = db.prepare('SELECT balance_minor FROM supplier_balances WHERE supplier_id=?').all(supplierId)
    const balanceMinor = owedMinor - refundDueMinor
    if (totals.length !== 1 || amount(totals[0].balance_minor,true) !== balanceMinor) {
      throw Error('Inconsistent supplier account')
    }
    return {supplierId,owedMinor,refundDueMinor,balanceMinor}
  })
}

export function readPurchases(db:DatabaseSync, input:SupplierHistoryFilter):SupplierResult<Page<SupplierPurchase>> {
  const invalid = {ok:false,code:'INVALID_INPUT'} as const
  if (!input || typeof input !== 'object' || isProxy(input) || Array.isArray(input)) return invalid
  const proto = Object.getPrototypeOf(input)
  if (proto !== null && proto !== Object.prototype) return invalid
  for (const key of Reflect.ownKeys(input)) {
    const d = Object.getOwnPropertyDescriptor(input,key)
    if (typeof key !== 'string' || !['supplierId','beforeId','limit'].includes(key) ||
        !d?.enumerable || !('value' in d)) return invalid
  }
  const {supplierId,beforeId,limit=25} = Object.assign(Object.create(null) as SupplierHistoryFilter,input)
  if (!positive(supplierId) || (beforeId !== undefined && !positive(beforeId)) ||
      !positive(limit) || limit > 100) return invalid
  return snapshot(db,supplierId,()=>{
    let previous = beforeId ?? null
    const items: SupplierPurchase[] = []
    for (const row of db.prepare(invoices).iterate(supplierId,previous,previous,limit+1)) {
      const item = decode(row,supplierId,previous)
      previous = item.id
      items.push(item)
    }
    return {items:items.slice(0,limit),more:items.length>limit}
  })
}
