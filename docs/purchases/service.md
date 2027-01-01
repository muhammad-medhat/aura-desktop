# Step 6.10.7 — Purchase management service

Extract over Step 6.10.6 at the project root. Schema 19 remains unchanged.
The synchronous service is for the main process. PurchaseBridge describes
the future asynchronous interface. No renderer, preload or IPC changes
are included.

## Construction

Use the current store connection and its live permission service. Recreate
the service if the store connection is replaced. It is safe to reuse the
same service across logins because each call captures its own session.

```ts
import { createPurchaseService } from './services/purchaseService.ts'

const purchases = createPurchaseService(db, permissions)
const quote = purchases.quotePurchase(draft)
if (quote.ok) {
  // Retain the reviewed quote and wait for the operator to confirm receipt.
  const postOnConfirmation = () => purchases.postPurchase({
    draft, expected: quote.data, payments: []
  })
}
```

Use the supplier service's lookupSuppliers for the active supplier picker.
Call only the explicit methods below from trusted main-process handlers.
Keep database access and permission checks in main.

| Operation | Service methods |
| --- | --- |
| Resolve SKU, barcode or variant | resolveVariant |
| Assemble and validate a draft | addPurchaseItem, validateDraft |
| Calculate negotiated costs and discounts | quotePurchase |
| Record confirmed receipt, invoice and initial payments | postPurchase |
| Settle a previously recorded purchase | payPurchase |
| Inspect invoices and financial history | getPurchase, listPurchases, listPurchasePayments |

## Authorization and employee identity

All nine operations require a current Pro administrator or manager with
purchases.manage, suppliers.manage, suppliers.balances and products.cost.
The existing edition policy enables Pro in development preview and uses
Standard in packaged builds. Standard, cashier, locked, expired, signed-out,
disabled and mandatory-password-change accounts are denied.

The service captures the employee object, ID and role before dispatch.
Every subsequent permission check must identify that same login, including
when the employee signs out and back in under the same ID. Repository
checks confirm the live database account. Writes reauthorize under the
SQLite lock and immediately before commit. Financial reads recheck after
their snapshot closes. Never supply an employee ID, role or permission flag
as a request field.

The invoice and receiving movements retain the employee who posted them.
Each later settlement records the employee who made that entry. A later
payment does not rewrite earlier records or receive the goods again.

## Validation and failure handling

The service forwards arguments without coercing or silently removing extra
fields. The repository validates exact plain records, current dependencies,
quantities, prices, discounts, invoice numbers and payment amounts in its
transaction. It recalculates each quote before posting and compares the
expected invoice balance before settlement.

For later payments pass purchaseId, the latest positive expectedBalanceMinor
and 1–10 payment parts. Each part includes method, amountMinor and reference
(use null when absent). This records completed payments locally. A local
rollback cannot reverse an external transfer.

- FORBIDDEN means access was denied. Clear sensitive results and check the session.
- INVALID_INPUT or INVALID_PAYMENT requires corrected input.
- STALE_RECORD requires reloading the invoice or quote and reviewing changes.
- DUPLICATE_INVOICE requires reviewing the supplier's existing invoice.
- BUSY preserves a caller-owned transaction. Let the existing operation finish.
- FAILED means data could not be safely read or recorded. Check history before
  retrying any uncertain write. A missing supplier reference does not prevent
  duplicate submissions.

See drafts.md, pricing.md, posting.md, payments.md and history.md for request
examples, amounts in minor units and cursor behavior.

## Verify with Node 24

```powershell
node --test tests/aura-purchase-service.test.mjs
npm run build
```

The tests use temporary in-memory stores, including a real login sequence
with generated credentials, permission revocation during settlement, session
replacement during posting, and access loss before financial results return.
