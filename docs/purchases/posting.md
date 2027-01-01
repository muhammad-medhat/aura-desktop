# Step 6.10.4 — Posting purchase invoices

Apply all files over Step 6.10.3 at the project root. Existing schema 19 is
sufficient. The first successful invoice creates invoice.purchases_next in
settings. This step adds a main-process operation. There is no new IPC or UI.

## Use

Obtain a quote using the live store connection and the signed-in user's
permission service. Keep the reviewed quote separate from any editable draft.
Call postPurchase only after the operator confirms receipt of the goods.

```ts
import { createPurchaseRepository } from './database/purchaseRepository.ts'

const repo = createPurchaseRepository(db, permissions)
const reviewed = repo.quotePurchase(draft)
if (reviewed.ok) {
  // At confirmation, pass the exact snapshot that was displayed.
  const result = repo.postPurchase({ draft, expected: reviewed.data, payments: [] })
  if (result.ok) {
    const { purchaseId, invoiceNo, paidMinor, balanceMinor } = result.data
  }
}
```

Use a Pro administrator or manager with the existing purchase, supplier,
balance and cost grants. Never send an employee ID or internal invoice number.
An empty payments array records the full net amount as payable. A zero-total
invoice has zero balance. Nonempty payments return INVALID_PAYMENT until
Step 6.10.5. No payment is silently ignored.

## Numbers and duplicates

The default starting number is PUR-000001. The prefix comes from
invoice.purchases_prefix. Width and start use invoice.number_width and
invoice.start_number. The next candidate is the greater of start and the
independent purchase counter. Reserved internal numbers are skipped under
the write lock, up to 1,000 candidates. Invalid settings or exhaustion
return INVALID_INVOICE_SETTINGS. No sales number is consumed.

Supply the supplier's invoice number whenever available. SQLite enforces
uniqueness per supplier using NOCASE (ASCII case folding). Different suppliers
may reuse a reference. A null reference permits distinct purchases without a
supplier number. In that case a repeated submission can create another
invoice. Disable repeated confirmation and check supplier history after an
uncertain response before retrying. No durable retry token is stored.

## Posting guarantees

- BEGIN IMMEDIATE serializes writers. A caller-owned transaction returns BUSY
  and remains under the caller's control.
- The repository rechecks session and account, reloads all active dependencies,
  recalculates the quote and compares every line and header field. On
  STALE_RECORD show the new quote for review. On DUPLICATE_INVOICE review
  the existing supplier invoice.
- The header stores the supplier ID, historical name, external reference,
  generated invoice number, timestamp and authenticated employee. Items store
  the variant ID, SKU, product and variant label, unit code, scaled quantity,
  negotiated cost, gross, combined discount and generated net total.
- Each line links to one positive purchase movement for the same employee
  and variant. Stock comes from the ledger. Do not also use manual receiving.
  Product catalog costs and retail prices stay unchanged.
- Before commit, the repository verifies the counter, invoice, line count,
  inventory deltas, totals, supplier balance bounds and live authorization.
  A failed write or commit rolls back all of them, including the new counter.
  Correct posted history through linked returns in the appropriate workflow.

## Verify with Node 24

```powershell
node --test tests/aura-purchase-invoice.test.mjs
node tests/purchase-posting-race.mjs
npm run build
```

The separate race check starts six workers against a disposable WAL database.
Three submissions share one supplier reference. The other three have unique
references. Expected results are four sequential invoices, two duplicate
rejections and eight units received. The fixture supplies a test session.
