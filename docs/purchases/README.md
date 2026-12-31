# Aura POS 6.10.1 — Purchases repository design

Apply over 6.9.8. From the project root with Node 24 and dependencies installed,
run `node docs/purchases/verify.cjs`. It checks the proposed TypeScript contract
and executes ten scenarios against disposable SQLite databases migrated through
the application's current migration runner.

This step adds design files only. Schema 19 already has the necessary ledger
tables and triggers. No startup, renderer, preload, IPC or production code changes.
The reference model accepts trusted fixture objects, uses thrown assertions and
models selected operations. Never point it at a live shop database. Implement
the public result types and runtime guards below before shipping the repository.

## Boundaries and ownership

| Operation | Responsibility |
| --- | --- |
| SupplierService.lookupSuppliers | Active picker, bounded search, ID, name and phone suffix |
| resolveVariant | Exact SKU, barcode or variant ID with unit and suggested cost |
| quotePurchase | One consistent read snapshot, no permanent reservation |
| postPurchase | One writer transaction covering the entire receipt |
| payPurchase | Later positive payments against one existing purchase |
| SupplierService.getSupplierBalance | Separate totals payable, refund due and signed net |
| SupplierService.getSupplierPurchases | Invoice history with immutable names and descending ID cursor |

Use one main-process SQLite connection and the existing PermissionService.
Purchase operations require Pro admin or manager with purchases.manage,
suppliers.manage, suppliers.balances and products.cost. Check the session before
validation, match the same employee ID, role and session object under lock and
again before releasing results or committing. Confirm the active database user
has no required password change. Existing supplier picker and financial reads
retain their own service permissions. Packaged builds currently use Standard.

Treat the contract in repository.contract.ts as the intended boundary. Reject
unknown keys, accessors, proxies, sparse arrays, invalid IDs and forged employee,
stock or invoice fields. Validate and copy plain data once. The draft contains
the negotiated cost. The expected quote is a comparison value only. Never use
its identifiers, labels or computed amounts to write the ledger. Return safe
error codes and no raw SQL, credentials or private supplier contact information.

## Selection and line rules

1. Resolve one active supplier. The optional supplier invoice reference is
   null or a trimmed, nonempty string up to 100 characters without controls.
   Keep leading zeros. Never identify the supplier by a name alone.
2. A simple product resolves to its sole unnamed variant. For a variable product
   require a specific variant. Keep barcode text exact and match SKU using
   SQLite NOCASE. Resolve in a named mode to avoid SKU/barcode ambiguity.
3. Require active variant, product, unit and any assigned category. Zero stock
   is allowed. Read SKU, current unit code, fixed precision, product and variant
   labels. Prefer Arabic with English fallback for each label separately.
4. Accept 1–100 unique variants. A repeated scan should prompt quantity editing.
   Reject duplicate variant IDs on submission, especially conflicting costs.
5. Parse unsigned decimal strings with parseUnitQuantity. Arabic and Persian
   digits and the Arabic decimal separator are supported. Require a positive
   scaled safe integer. Reject excess precision, exponents and fractional pieces.
6. Catalog cost is a suggestion. A manager confirms the invoice cost per whole
   unit in nonnegative currency minor units. Preserve catalog cost and selling
   price. Any automatic repricing or weighted-average costing needs a separate
   business decision and audit trail.

## Amounts and rounding

Use integer minor units and BigInt intermediates. For precision d, scale is
10^d. Compute gross as floor((quantityScaled × unitCostMinor + floor(scale / 2))
/ scale). Apply each line's fixed discount first. Reject negative amounts or
discounts exceeding their base. Allocate a fixed invoice discount across the
remaining line bases proportionally. Floor shares, distribute residual minor
units by largest remainder and break ties by ascending variant ID. Preserve
receipt order. A zero base allows only zero additional discount.

Store the combined line discount. SQLite generates total_minor. The sum of
line totals must equal gross minus both discount layers. Keep inputs, outputs,
inventory totals and running sums within safe integer range. Reject products
that would overflow SQLite signed 64-bit arithmetic in the gross calculation
or subsequent cumulative return calculation. The prototype reuses the pure
sales rounding function with purchase costs. A production extraction should
retain these same tests and avoid importing checkout authorization rules.

### Worked receipt

| Line | Quantity | Unit cost | Gross | Line discount | Invoice share | Net |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Ring | 2 pcs | 100 | 200 | 20 | 10 | 170 |
| Blue ribbon | 1.250 m | 302 | 378 | 0 | 20 | 358 |
| Total | | | 578 | 20 | 30 | 528 |

A cash payment of 100 and card payment of 200 leave 228 payable. With two
currency decimal places that is EGP 2.28. Inventory increases by 2 pieces and
1,250 scaled meter units. A later transfer of 200 and wallet payment of 28
settle the balance without a second stock movement.

## Atomic posting sequence

1. Refuse nested transactions with BUSY. Start BEGIN IMMEDIATE. Reauthorize,
   reload the active supplier and dependencies, and recalculate the entire
   quote. Reject changed snapshots with STALE_RECORD. Recheck current stock
   for overflow. Availability never limits incoming quantities.
2. Read invoice.purchases_prefix, invoice.start_number and invoice.number_width
   from settings. Validate positive decimal integers, width 1–16, a visible
   trimmed prefix and no controls or embedded NUL. Keep invoice.purchases_next
   separate from sales and initialize lazily. Start at max(start, next).
   Under the lock skip occupied internal numbers, bounded to 1,000 candidates,
   and advance the counter in the same transaction. Defaults produce PUR-000001.
3. Insert purchases with trusted employee, internal number, supplier ID,
   current supplier name and optional supplier reference. Database uniqueness
   applies store-wide to purchase numbers and per supplier to non-null external
   numbers, using SQLite NOCASE. Never replace an existing invoice.
4. For each line insert one positive purchase stock_movements row. Use its
   generated ID exactly once in purchase_items with the matching variant,
   scaled quantity, SKU, item label, unit, cost, gross and combined discount.
   Verify generated totals and inventory_balances against the initial quantity
   plus the received amount. Never update a cached stock field or also call
   manual receiving.
5. Insert initial supplier_payments after all lines exist. Reconcile the
   purchase_balances view with the calculated invoice, net payment and balance.
   Verify row counts, generated IDs, actor and next number. Reauthorize and
   commit before returning the receipt.
6. On any error, including commit failure, roll back the owned transaction.
   Preserve caller transactions. Map contention to BUSY, actual invoice conflicts
   to DUPLICATE_INVOICE and unexpected failures to FAILED. A lost reply after
   commit requires reconciliation before retrying. A null external reference
   provides no idempotency guarantee. A durable request key would require a
   future schema decision.

## Payments, refunds and history

Accept zero to ten initial payments. An empty array records a fully unpaid
purchase. Each payment is positive, uses cash, card, transfer or wallet, and
has a nullable trimmed reference. No change or overpayment. A zero-net invoice
has no payments. For later settlement require 1–10 payments, a purchase ID
and the expected positive outstanding amount. Compare the balance again
under BEGIN IMMEDIATE. Do not create stock movements or alter original lines.

For each invoice, net purchases equal discounted original lines less returned
lines. Net paid equals payments sent less refunds received. Balance equals
net purchases minus net paid. Sum positive balances separately from the
absolute value of negative balances. Use supplier service reads to reconcile
the signed account against supplier_balances. New purchases require active
suppliers. Existing debt can be settled after archival. Negative balances
require a separate supplier refund operation. Preserve previous snapshots.
Corrections use linked return lines and supplier_return movements. Never
edit or delete posted history.

## Implementation sequence

| Step | Deliverable |
| --- | --- |
| 6.10.2 | Validate drafts and resolve active suppliers, variants, SKU, barcode and unit quantities |
| 6.10.3 | Quote negotiated costs, fractional quantities and allocated discounts |
| 6.10.4 | Post numbered invoices, snapshots and atomic stock increases |
| 6.10.5 | Record initial and later payments and reconcile open balances |
| 6.10.6 | Read purchase details and history with payment and return summaries |
| 6.10.7 | Enforce the management service, permissions and session boundaries |
| 6.10.8 | Test concurrent numbering, duplicate submissions, rollback and full regression |

The ten design scenarios cover example behavior and failure paths. Production
concurrency, recovery, IPC and UI testing remain later work.
