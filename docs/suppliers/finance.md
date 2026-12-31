# Step 6.9.6 — Supplier balances and purchase history

Apply to 6.9.5 at the project root. The database stays on schema 19.
No UI or IPC changes are included. Use the main-process repository with a
current Pro manager or administrator. Both financial operations require
suppliers.manage and suppliers.balances. History also requires purchases.manage.
Status changes now check suppliers.balances as specified in the supplier design.

## Reading balances

```ts
const result = repo.getSupplierBalance(supplierId)
if (result.ok) {
  const { owedMinor, refundDueMinor, balanceMinor } = result.data
}
```

All amounts are safe integers in the store currency's minor units. For each
invoice, subtract returns from discounted purchases and subtract refunds
received from payments sent. Subtract net payments from net purchases.

| Field | Meaning |
| --- | --- |
| owedMinor | Sum of positive invoice balances payable to the supplier |
| refundDueMinor | Absolute sum of negative invoice balances due back to the shop |
| balanceMinor | owedMinor minus refundDueMinor |

A balance of zero can still include open invoices. For example, 900 payable
and 900 awaiting refund give a net of zero. Display all three amounts.
Never use the signed net alone to decide whether archival is safe.

## Reading history

```ts
const page = repo.getSupplierPurchases({ supplierId, limit: 25 })
if (page.ok && page.data.more) {
  const items = page.data.items
  const beforeId = items[items.length - 1].id
  const next = repo.getSupplierPurchases({ supplierId, beforeId, limit: 25 })
}
```

IDs descend. Omit beforeId on the first page. Pass the last displayed ID
as an exclusive cursor for that supplier. The default limit is 25, range
1–100. Refresh from the first page for new invoices. Every call reads a
fresh SQLite snapshot, so later payments can change an older invoice.

Each item includes the stored supplier name, internal and optional supplier
invoice numbers, purchase ID, supplier ID and timestamp. purchasedMinor
includes line discounts. returnedMinor records return value. sentMinor and
refundedMinor record money actually exchanged. netMinor, paidMinor and
balanceMinor are the resulting invoice totals.

## Integrity and errors

A supplier with no purchases has zero totals and an empty page. Archived
suppliers retain history. A missing supplier yields NOT_FOUND. A caller-owned
transaction yields BUSY. Invalid options yield INVALID_INPUT. Access failures
yield FORBIDDEN. Treat FAILED as unavailable financial data and investigate
before relying on the amounts. Never replace a failed result with zero.

History checks the selected invoices and lookahead row against purchase_balances.
The balance operation checks all supplier invoices and reconciles their signed
sum against supplier_balances. Missing original lines, unsafe amounts or
inconsistent totals fail the read. No balances are persisted.

## Local verification

```powershell
node --test tests/aura-supplier-finance.test.mjs
npm run build
```
