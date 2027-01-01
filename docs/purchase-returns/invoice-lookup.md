# Step 6.11.2 — Find a purchase for return

Use createPurchaseReturnRepository from src/main/database/purchaseRepository.ts in the main process with a SQLite connection and the session permission service. Both methods are read-only and return PurchaseResult. They require the purchase, supplier, supplier balance and product cost permissions and a current active administrator or manager. Do not expose the internal database reader to the renderer.

```ts
const returns = createPurchaseReturnRepository(db, permissions)
const matches = returns.search({search:'PUR-000', supplierId:1, limit:25})
const byId = returns.lookup({purchaseId:1})
const byNumber = returns.lookup({invoiceNo:'PUR-000001'})
const external = returns.lookup({supplierId:1, supplierInvoiceNo:'A1'})
```

Search uses literal substring matching on the internal and external numbers only. Reuse nextCursor with the same search and supplier. A candidate list can contain several suppliers. Exact external lookup always requires a supplier ID. An archived supplier remains visible with supplierActive set to false. Labels, SKU, units, prices and discounts come from the invoice.

| Eligibility | Meaning |
| --- | --- |
| FULL | Every remaining quantity is in stock, including after earlier returns. |
| PARTIAL | At least one unit or fraction can be returned but stock cannot cover every remaining line. |
| NO_STOCK | Original quantities remain but none are available. |
| FULLY_RETURNED | No quantities remain. A supplier refund can still be pending. |

For each original item, remainingQuantityScaled excludes earlier returns. maxReturnQuantityScaled also accounts for current stock. Divide scaled values by 10 raised to decimalPlaces for display. remainingMinor is the value of the entire unreturned quantity after allocated discounts. It is independent of current stock. outstandingMinor and pendingRefundMinor are separate invoice amounts in minor currency units.

No stock is reserved. Future posting must re-read the invoice and stock inside its own write transaction. The public lookup returns BUSY inside caller-owned transactions. Missing records return NOT_FOUND, denied access returns FORBIDDEN and integrity failures return FAILED.

Run `node --test tests/aura-purchase-return-lookup.test.mjs` from the project root.
