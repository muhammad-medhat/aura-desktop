import type { DatabaseSync } from 'node:sqlite'
import type { PurchasePayment, PurchaseResult, PurchaseSettlement } from '../../shared/purchases'

const safe = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

// Compare the view with independently grouped amounts. Never join raw lines to raw payments.
function ledger(db: DatabaseSync, purchaseId: number) {
  return db.prepare(`WITH items AS (
      SELECT count(CASE WHEN original_item_id IS NULL THEN 1 END) originals,
        sum(CASE WHEN original_item_id IS NULL THEN total_minor ELSE 0 END) purchased,
        sum(CASE WHEN original_item_id IS NOT NULL THEN total_minor ELSE 0 END) returned
      FROM purchase_items WHERE purchase_id=?
    ), payments AS (
      SELECT count(*) entries,
        coalesce(sum(CASE WHEN direction='payment' THEN amount_minor ELSE 0 END),0) sent,
        coalesce(sum(CASE WHEN direction='refund' THEN amount_minor ELSE 0 END),0) refunded
      FROM supplier_payments WHERE purchase_id=?
    )
    SELECT p.supplier_id, b.net_minor,b.paid_minor,b.balance_minor,items.*,payments.*
    FROM purchases p JOIN suppliers s ON s.id=p.supplier_id
    LEFT JOIN purchase_balances b ON b.purchase_id=p.id AND b.supplier_id=p.supplier_id
    CROSS JOIN items CROSS JOIN payments WHERE p.id=?`).get(purchaseId,purchaseId,purchaseId)
}

// Both posting and later settlement run inside the repository's BEGIN IMMEDIATE.
// The caller must abort the transaction on any failure, including a failed readback.
export function recordPayments(
  db: DatabaseSync, actorId: number, purchaseId: number, expected: number,
  payments: readonly PurchasePayment[], initial: boolean
): PurchaseResult<PurchaseSettlement> {
  const failed = {ok:false,code:'FAILED'} as const
  if (!db.isTransaction) return failed
  const before = ledger(db,purchaseId)
  if (!before) return {ok:false,code:'NOT_FOUND'}
  const {originals,purchased,returned,sent,refunded,entries,net_minor,paid_minor,balance_minor} = before
  if (!safe(originals) || !originals || !safe(purchased) || !safe(returned) ||
      !safe(sent) || !safe(refunded) || !safe(entries) || !safe(net_minor) || !safe(paid_minor) ||
      purchased-returned !== net_minor || sent-refunded !== paid_minor || sent > purchased ||
      net_minor-paid_minor !== balance_minor || (initial && entries !== 0)) return failed
  if (balance_minor !== expected) return {ok:false,code:initial ? 'FAILED' : 'STALE_RECORD'}

  // Subtract from the live remainder to avoid overflowing a running split sum.
  let remaining = expected
  for (const payment of payments) {
    if (payment.amountMinor > remaining) return {ok:false,code:'INVALID_PAYMENT'}
    remaining -= payment.amountMinor
  }
  const insert = db.prepare(`INSERT INTO supplier_payments
    (purchase_id,user_id,direction,method,amount_minor,reference)
    VALUES(?,?,'payment',?,?,?) RETURNING id`)
  for (const {method,amountMinor,reference} of payments) {
    const id = insert.get(purchaseId,actorId,method,amountMinor,reference)?.id
    if (!safe(id) || id === 0) return failed
  }

  const after = ledger(db,purchaseId)
  const paidMinor = net_minor - remaining
  if (!after || after.supplier_id !== before.supplier_id || after.purchased !== purchased ||
      after.returned !== returned || after.net_minor !== net_minor || after.refunded !== refunded ||
      after.entries !== entries+payments.length || after.sent !== sent+(expected-remaining) ||
      after.paid_minor !== paidMinor || after.balance_minor !== remaining) return failed
  // Check after the payment so fully paid invoices consume no payable capacity.
  const account = db.prepare(`SELECT sum(max(balance_minor,0)) <= ? AND
    sum(max(-balance_minor,0)) <= ? AS within_limits FROM purchase_balances WHERE supplier_id=?`)
    .get(Number.MAX_SAFE_INTEGER,Number.MAX_SAFE_INTEGER,before.supplier_id)
  if (account?.within_limits !== 1) return {ok:false,code:'AMOUNT_OVERFLOW'}
  return {ok:true,data:{purchaseId,paidMinor,balanceMinor:remaining}}
}
