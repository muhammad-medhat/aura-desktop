# Aura POS 6.7.8 | Checkout integration tests

Apply the four files over 6.7.7. No production code or schema changes.

## Run the checks

With Node 24 and project dependencies installed, run from the project root

    node scripts/verify-sales.cjs

The runner checks the sales design and TypeScript contract, then invokes
the existing customer, inventory and catalog verification chain. This
includes the production build and every tests/*.test.mjs file. The final
success message is "PASS Step 6.7.8 checkout integration and regression checks."

For checkout integration alone run

    node --test tests/aura-sales-integration.test.mjs

The tests use temporary file-backed SQLite databases with WAL, foreign keys,
the real migrations, temporary employee logins and the main-process services.
They do not read store data. Two workers log in independently and wait at a
shared gate before posting. Either can win the last 1.250 m of cord. Exactly
one sale must commit. With sufficient stock, both credit sales must survive
with distinct invoices and correct employee links, receipts and debt.

Failure tests compare persisted records before and after a rejected payment
and a deferred constraint failure at commit. Other checks cover stale prices,
stock changes, locked sessions, role restrictions and edition boundaries.
The tests exercise backend checkout. They do not simulate a payment terminal,
printer, renderer or IPC transport.

## Sell on account

Use the main-process cart service with an active customer's ID. For a
quoted total of 10000 minor units, this records 3500 in cash and adds
6500 to the customer's outstanding debt.

```ts
const result = service.postSale({
  ...cart,
  customerId: selectedCustomer.id,
  expectedTotalMinor: 10000,
  payments: [{ method: 'cash', tenderedMinor: 3500 }]
})
```

Use an empty payments array for full credit. The unpaid remainder of a
positive invoice automatically requests credit. Confirm the intended amount
with the operator before submitting. A fully discounted invoice requires
no credit permission. No customer is mandatory for a fully paid walk-in.

Only Pro administrators and managers with sales.credit may leave a
balance. The payment planner supplies the expected balance internally.
Clients cannot set debt, authorization or employee fields. Under the write
lock, checkout checks the session and the repriced total before deducting
stock. It verifies credit permission again using the stored invoice balance
before commit. An unexpected balance, unsafe accumulated debt or revoked
permission aborts the transaction.

Use the authorized customer service for the full account summary.
The checkout response exposes only the current invoice balance. The
customer's owed amount must rise by exactly that amount while pending
refunds remain unchanged. Later collections against older invoices are
separate from payments made at checkout.

## Record confirmed payments

Call the synchronous main-process cart service once with the cart used
for the displayed quote and the confirmed payments. For example, for a
total of 10000 minor units, the following returns 1000 in change.

```ts
const result = service.postSale({
  ...cart,
  expectedTotalMinor: 10000,
  payments: [
    { method: 'card', amountMinor: 4000, reference: 'TX-123' },
    { method: 'cash', tenderedMinor: 7000 }
  ]
})
```

The receipt reports paidMinor 10000, balanceMinor 0 and changeMinor 1000.
Use transfer or wallet with the same fields as card. Provide up to ten
entries including at most one cash tender. The service reads back each
receipt and checks the invoice balance inside the stock transaction.
A partial payment can create customer debt under the Pro credit rules below.

The service records payments confirmed outside Aura POS. It does not
authorize cards, initiate transfers or reverse payments at a provider.
Supply only transaction identifiers. Never enter account details, PINs or
security codes. Numeric references resembling card numbers (12–19 digits
with optional spaces or hyphens) are rejected. Reconcile external payments
before retrying an uncertain result. No renderer or IPC changes are included.

## Create an invoice

Use `createSalesInvoice(db, permissions, cart, expectedTotalMinor, settle)`
from salesInvoiceRepository.ts within the main process. The stock guard owns
the transaction. Pass a trusted synchronous settlement function that writes
receipts on the same connection using the supplied invoice and actor ID.
Return a SaleResult containing paidMinor, the amount applied after change.
Never pass this callback through IPC. The postSale implementation in salesPayments.ts supplies this callback.

The writer saves the customer name and employee ID on the header. Each
line captures the SKU, product label, unit, quantity, price, internal cost,
gross and allocated discount at checkout. The public result excludes cost.
The guard validates the outstanding balance against the employee and edition
before commit. A failed sale rolls back all writes including the counter.

Defaults generate INV-000001. The first successful sale creates
invoice.sales_next. Prefix and width changes preserve this counter. The
start setting can raise the next number. The writer checks up to 1,000
candidates under the SQLite write lock. Existing numbers are skipped using
the unique index's NOCASE comparison. The sequence follows the stored
counter and start value. When importing historical invoices, set the start
above the last imported number to avoid filling earlier gaps.

## Refresh stock

Call `salesCartService.checkStock(cart)` on demand, including after edits
and before payment. Each call reads a fresh, consistent SQLite snapshot.
The response includes an overall sufficient flag and one variantId and
sufficient flag per line. No inventory counts or costs leave the repository.
Quantities use the configured unit scale. For a three-decimal meter,
1.250 m is 1250 units and 1251 is one unit too many when 1250 remain.
Refreshes neither reserve stock nor subscribe to future changes.

## Commit stock with an invoice

Only trusted main-process code may call
`withCheckoutStock(db, permissions, cart, expectedTotalMinor, writeInvoice)`.
The guard owns BEGIN IMMEDIATE, revalidates the cart and session, checks the
total, then conditionally inserts one negative sale movement per variant.
The synchronous writer must use the same connection, use the supplied
movementIds in quote order and return a successful result with a new saleId
or a failure. Never open or end a transaction in the writer, deduct again,
perform external side effects or accept a callback from IPC. The guard
checks invoice links, totals, remaining stock and authorization before commit.
A failed write rolls back the whole sale. On BUSY refresh after the other
writer finishes. On INSUFFICIENT_STOCK revise the cart. A successful quote
never guarantees later availability.

## Quote a cart

Call quoteSale on the main-process sales cart service. Pass the original
SaleCart with unit prices as expected values. The repository rebuilds the
cart from a consistent SQLite snapshot and computes the sale quote from
stored prices. A quote creates no invoice and reserves no stock.

```ts
const result = service.quoteSale(cart)
if (!result.ok) return result
const { lines, grossMinor, discountMinor, totalMinor } = result.data
```

The input discountMinor on each line is a fixed discount on the merged line,
regardless of quantity. The cart discountMinor is an additional fixed amount.
Use minor currency units throughout. For EGP with two decimal places, 125
means EGP 1.25. Percentage inputs are outside this contract.

The returned line discountMinor includes its share of the invoice discount.
The returned header discountMinor is the sum of all combined discounts.
Keep the input cart separate. Feeding allocated amounts back as input would
apply the invoice discount twice. Only the public quote contains receipt
labels and prices. No cost figures or stock counts are returned.

| Result | Handling |
| --- | --- |
| INVALID_DISCOUNT | Use nonnegative safe integers within line gross and post-line subtotal |
| FORBIDDEN | Verify the session and sales.discount permission |
| PRICE_CHANGED | Refresh prices and confirm a new quote |
| AMOUNT_OVERFLOW | Reduce quantities or check the configured price |
| INSUFFICIENT_STOCK | Reduce the requested quantity or refresh availability |

## Using the service

The example assumes the live database and permission service are available
in the main process. Calls return a SaleResult. Keep the old cart on failure.

```ts
import { createSalesCartService } from './services/salesCartService.ts'
import type { SaleCart } from '../shared/sales'

const service = createSalesCartService(db, permissions)
const empty: SaleCart = { customerId: null, lines: [], discountMinor: 0 }
const first = service.addItem(empty, { mode: 'barcode', barcode: '00123' })
if (first.ok) {
  const checked = service.validateCart(first.data.cart)
  // Render checked.data.items only when checked.ok is true.
}
```

- resolveProduct(source) accepts a barcode string, SKU string or selected
  variant ID. Examples are { mode: 'sku', sku: 'RG-A' } and
  { mode: 'variant', variantId: 7 }. Use the existing catalog search to find
  candidate variants. Missing and inactive items both return NOT_FOUND.
  Out-of-stock items resolve with available false.
- addItem(cart, source, quantity?) accepts one completed keyboard scanner
  input at a time. It strips one trailing CR, LF, CRLF or tab from a barcode.
  Supply the quantity as text in display units, e.g. '١٫٢٥٠'. Omission means
  one piece for zero-decimal units. Measured items require explicit input.
  Resolve the product first if a measured quantity prompt is needed.
- validateCart(cart) requires 1–100 unique lines. Both cart methods return
  a new cart and items in matching order. Pass only the returned cart to
  subsequent operations. Quantities inside cart lines are scaled integers.
  Editing quantities from text must use parseUnitQuantity with the item's
  decimalPlaces. Remove a line instead of submitting a zero quantity.
- Repeated additions merge by variant ID. A submitted cart containing
  duplicate IDs fails with DUPLICATE_VARIANT. Refresh stale prices on
  PRICE_CHANGED and ask the operator to confirm. All three cart operations
  enforce the same discount and overflow checks.
- All item reads require sales.create and products.lookup. A selected
  customer also requires customers.lookup. Permissions and the live session
  are checked before and after the snapshot. Neither costs nor exact stock
  counts are returned. As with any quantity check, repeated attempts may
  reveal how many units are available.
- Reads never reserve or deduct inventory. A competing sale may change
  availability immediately afterward. Posting must repeat the checks under
  a writer lock. The following design describes subsequent phases.

## Boundaries

| Entry point | Responsibility |
| --- | --- |
| Catalog lookup | Resolve exact barcode or SKU, or search by text |
| Customer lookup | Select an active customer using the limited checkout projection |
| quoteSale | Validate and reprice the cart in one read snapshot. No reservation or writes |
| postSale | Revalidate, settle and commit one invoice and its stock deductions |
| Return and collection services (later) | Append linked returns and receipts or refunds to existing invoices |

The future main service must derive SaleContext from the live authenticated
session. Require sales.create and products.lookup, plus customers.lookup if
a customer is supplied. Verify the same employee and edition again inside
the write transaction and before releasing quote results. Reject locked,
expired, replaced or password-change-required sessions. Never accept employee
identity, costs, invoice numbers, balances or permission flags from the client.
Restrict IPC to trusted senders, exact plain data records and dense arrays.
Reject hidden fields, accessors, proxies and unknown properties. Keep SQL
parameters bound and return public errors without internal details.

## Scanner and cart

1. Treat keyboard-wedge input as text. Remove the scanner terminator and
   call the existing catalog service lookup with mode barcode. Preserve zeros
   and case. No numeric coercion, substring match or automatic SKU fallback.
   Offer separate SKU and text modes. Unknown or inactive codes cannot add
   a line. The available flag is advisory and reveals no stock count.
2. Repeated piece scans increment one line. For fractional units prompt for
   measured quantity. Use parseUnitQuantity with the persisted unit precision
   (0–3). Arabic and English input are supported. Reject excess precision
   without rounding. Never treat a barcode as a weight without a configured
   format. The repository accepts one positive scaled quantity per variant.
3. Proposed limits are 1–100 unique lines and at most 10 payment entries.
   Validate positive safe IDs, safe integer amounts and exact fields.
   Reject duplicate variants, unavailable products, inactive units or
   categories and requested quantities above inventory_balances.
4. Read current price, cost, exact SKU, product and variant labels, unit code
   and precision from SQLite. Compare expectedPriceMinor and expectedTotalMinor
   against trusted calculations. A mismatch requires a fresh quote and operator
   confirmation. Never accept an override from checkout. Snapshot the product
   label plus variant label, preferring Arabic with English fallback, and the
   current active customer's name. Walk-ins use null for both customer fields.

## Pricing and discounts

Money uses integer minor units for the configured currency. Use BigInt for
intermediate products and allocation. Keep public amounts JSON-safe numbers.
For scale S = 10^decimalPlaces, gross = floor((price × quantityScaled +
floor(S/2)) / S). Round once per merged line. Reject unsafe totals and
numerators outside signed SQLite integer range, including the future return
calculation in migration 006. A 0.500 m line at 101 minor units per metre
rounds to 51. Do not use binary floating point for monetary calculations.

The sales.discount permission allows admins and managers to apply discounts
in Standard and Pro. Cashiers can quote at the listed price. The service
checks permission before calculation and again before releasing the result.
Use fixed amounts only. A line discount cannot
exceed gross. Apply the invoice discount to the remaining line amounts.
Allocate integer floors proportionally, then assign residual minor units by
descending remainder with ascending variant ID as the tie breaker. For zero
subtotal allow only zero invoice discount. Persist each combined discount in
sale_items.discount_minor. SQLite generates total_minor. Never subtract the
header discount a second time. Returns use the original allocated snapshots.

| Example | Gross | Line discount | Invoice share | Final |
| --- | ---: | ---: | ---: | ---: |
| Cord, 0.500 m at 101 | 51 | 0 | 0 | 51 |
| Ring, 1 piece at 100 | 100 | 0 | 1 | 99 |
| Total | 151 | 0 | 1 | 150 |

## Settlement and credit

Validate positive amounts. Sum card, transfer and wallet payments first.
Reject noncash overpayment. Accept at most one cash tender, only when a
positive remainder exists. Apply min(tender, remainder). Return the excess
as change. For the example above, card 70 and cash tendered 100 yield a cash
receipt of 80 and change of 20. Insert only the applied amounts as positive
receipts. Change is not a refund. Reject zero receipts. Never store card
credentials. Optional references are external transaction IDs only, trimmed
and bounded to 100 visible characters. External authorization and reversal
must be handled separately from SQLite. Schema 17 does not retain tendered
cash or change for reprints. They are immediate response fields only.

| Final SQLite balance | Standard | Pro |
| --- | --- | --- |
| Zero, including fully discounted sale | Allowed | Allowed |
| Positive, active customer, admin or manager | Reject | Require sales.credit |
| Positive, cashier or walk-in | Reject | Reject |
| Negative | Reject | Reject |

Zero payments are possible for a zero total or an authorized fully credit
sale. Always call permissions.requireCheckout with the stored sale_balances
amount and linked customer before commit, even for zero. Verify the same
session, and map authorization failures to FORBIDDEN. A positive Pro sale
without a customer needs CUSTOMER_REQUIRED. No independent debt row is
necessary. customer_balances already derives debt from posted invoices.

## Atomic posting sequence

1. Validate the request and authorize in main. If the supplied connection
   already owns a transaction, return BUSY. Acquire BEGIN IMMEDIATE before
   reading any mutable checkout state. Reauthorize and reprice from SQLite.
2. Recheck active customer and product dependencies under lock. Validate
   the entire cart and payment plan before inserting the first row.
3. Read invoice.sales_prefix, invoice.number_width and invoice.start_number.
   The counter uses the settings key invoice.sales_next,
   initialized lazily on first successful posting. Validate decimal strings
   strictly, positive safe start and next values, width 1–16, nonblank
   trimmed prefix without controls. Use max(start,next) and pad without truncation.
   Example output is INV-000001. Skip existing invoice numbers using SQLite's
   NOCASE comparison. Cap attempts at 1,000 and fail on exhaustion or overflow.
   Keep the sequence across prefix changes. Advance it inside the same
   transaction. The unique invoice constraint remains authoritative.
4. The stock guard creates one sale movement per line. Inside its writer,
   insert the sales header with employee ID and customer name and link
   each movement ID to exactly one sale_items row. Store authoritative unit cost internally. Never update
   the inventory view directly. Migrations 005, 006, 013 and 017 enforce stock,
   movement linkage, snapshots and active customer restrictions.
5. Insert applied receipts. Compare sale_balances net, paid and outstanding
   values with the calculated amounts. Check line and movement counts, IDs
   and expected final stock. Run authorizeSettlement using the real permission
   service. Commit before returning a public receipt. Print after commit.
6. Roll back only an owned transaction on any error. Map busy or locked to
   BUSY. Quarantine a connection on rollback failure. A print failure requires
   a reprint. Never repost automatically after an uncertain commit. Schema
   17 has no durable checkout request ID. Prevent double submission in the UI
   and reconcile uncertain results against invoice history. Exactly-once
   retry support would require a later persistent request key.

## Verification

From the project root with Node 24 and installed dependencies run

    node --test tests/aura-sales-cart.test.mjs
    node --test docs/sales/checkout-design.test.mjs tests/aura-editions.test.mjs tests/aura-permissions.test.mjs
    npx --no-install tsc --noEmit --strict --skipLibCheck --target ES2022 --module ESNext --moduleResolution bundler --types node docs/sales/repository.contract.ts
    npm run build

The examples use disposable databases, simple product fixtures, simulated
sessions and actual migration triggers. The arithmetic helper and SQL example
are design checks only. Production must additionally enforce the input
boundary, session lifecycle, reference validation and post-write checks above.
