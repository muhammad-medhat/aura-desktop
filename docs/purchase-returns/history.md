# Step 6.11.6 — Return and refund history

Apply over 6.11.5. Use createPurchaseReturnRepository in the main process with the current permission service. Both reads use a SQLite snapshot and the purchase permission checks. No database migration is required.

```ts
const repo = createPurchaseReturnRepository(db, permissions)
const filter = {supplierId:1, from:'2027-01-01', to:'2027-01-31', limit:25}
const first = repo.history(filter)
if (first.ok) {
  const {items, nextCursor} = first.data
  const row = items[0]
  if (row) repo.detail({kind:row.kind, id:row.id})
  if (nextCursor) repo.history({...filter, cursor:nextCursor})
}
```

## Event identity

Use kind and id together as the list key. Schema 19 stores each returned item separately and links receipts to the purchase invoice. Several events can share the same timestamp and a return and a refund can have the same numeric ID. Do not infer return batches or allocate receipts to individual lines by time.

- A return uses the purchase item ID and movement timestamp. It identifies the original item, movement, historical SKU, item name, unit, unit cost, quantity, discount, gross, total and reason. Legacy missing reasons remain null. Divide quantityScaled by 10 raised to decimalPlaces for display.
- A refund uses the supplier payment ID and receipt timestamp. It includes method, amountMinor and reference. Outgoing supplier payments are excluded.
- Employee IDs identify who performed the movement or recorded the receipt. Employee names use the current display name. Supplier names and invoice numbers come from the original purchase snapshot.

## Financial totals

For a date range, sum totalMinor on return rows for goods returned and amountMinor on refund rows for money received. Amounts are in minor currency units.

The invoiceReturnedMinor, invoiceRefundedMinor, invoiceBalanceMinor and invoicePendingMinor fields are current whole-invoice values repeated on every event. Never sum them across rows. A later receipt changes the pending amount shown on earlier events. A positive invoiceBalanceMinor is owed to the supplier. A negative value means a refund remains due.

## Filters and paging

All filters are optional. Combine purchaseId, supplierId, employeeId, kind ('return' or 'refund'), from and to. Dates are inclusive UTC calendar dates in YYYY-MM-DD format. The default limit is 25 and the allowed range is 1–100. Results sort newest first, then by kind and ID descending. Use nextCursor unchanged with the same filters until null. Start a new search after changing filters. Each page reflects a new database snapshot.

Run `node --test tests/aura-purchase-return-history.test.mjs` and `npm run build` from the project root.
