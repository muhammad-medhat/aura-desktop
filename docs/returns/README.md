# Aura POS 6.8.1 | Sales returns and refunds

Design package for 6.7.8 and SQLite schema 17. Extract at the project root.
No migration, production imports, renderer changes or live database access.
Run with installed project dependencies and Node 24 from the project root.

    node docs/returns/verify.cjs

The runner type-checks repository.contract.ts and executes returns-design.test.mjs.
The tests create real checkout invoices with the existing service, simulated employee
sessions, disposable databases and migration triggers. reference.mjs models arithmetic
and selected SQL paths for trusted fixtures. It omits the production input boundary,
complete invoice projection and several post-write checks below. Do not expose it via IPC.

## Repository boundary

Implement a synchronous repository in the main process. Inject DatabaseSync and the
real PermissionService. A later service owns input validation and public projections.
All methods return ReturnResult. Never accept a user ID, selling price, cost, discount,
customer ID, stock delta, permission flag or calculated entitlement from the client.
Expected amounts are comparison guards only.

| Method | Input and outcome |
| --- | --- |
| getInvoice | Exactly one positive sale ID or trimmed exact invoice number using the sales.invoice_no NOCASE index. Return original lines with remaining quantities and invoice totals, including settled and exhausted invoices. |
| quoteReturn | Rebuild a full or partial selection in a single read snapshot. Return line amounts, debt reduction and refundable amounts. No stock reservation. |
| postReturn | Repeat validation under the write lock. Restore accepted items and optionally settle some or all of the invoice refund. |
| postRefund | Settle an existing negative invoice balance without a new return, movement or quantity change. |

Standard and Pro allow administrators and managers with sales.return. Require an active
session with no outstanding password change. Check permission before lookup, then
requireInvoice with sales.user_id read from SQLite. Repeat in the transaction and
immediately before commit using the same session identity. Cashiers cannot return
even their own sales. Never use sales.credit to gate repayment of an existing obligation.
Return only invoice data needed for the task. Exclude unit costs, employee secrets,
customer contact details, account-wide balances and internal payment references.

## Reconstruct one invoice

1. Start a read transaction for lookup or quote. Fetch the immutable sales header,
   sale_balances, original sale_items where original_item_id IS NULL and their unit
   precision. Use the original SKU, unit code, item name, price and internal cost.
   Neither a renamed product nor a disabled barcode changes the snapshot. Do not
   create another sales header or increment invoice.sales_next.
2. Sum prior return quantities, discounts and total_minor grouped by original_item_id
   before joining to original lines. Aggregate payments separately to avoid multiplying
   rows. Reconcile net, paid and balance against sale_balances. Reject missing originals,
   incorrect movement signs, missing unit precision, inconsistent sums or unsafe values.
   Historical eligibility follows the invoice even if the product or customer is now
   inactive. Never reactivate a record. Flag restored inactive inventory for review.
3. Return the maximum item ID and maximum payment ID for this sale as its revision,
   using zero for no payments. All application inserts use SQLite-generated IDs.
   Re-read both under lock. Reject either change or a changed quote as STALE_INVOICE.
   A revision is a concurrency check, not a durable request identifier.
4. Full means all outstanding quantities, including the remainder after earlier
   partial returns. Partial accepts 1 to 100 distinct original item IDs on this
   invoice only. Reject return rows, foreign lines, duplicates and exhausted lines.
   Parse user-entered quantities with parseUnitQuantity using the original precision.
   Require positive safe scaled integers at most sold minus previously returned.
   Do not round excess precision. A zero-value line may still restore stock.

## Allocation that matches migration 006

For each original line let Q be sold quantity, R already returned and q requested.
Let D be the original stored discount including its allocated invoice share, and N
the original total after discount. All money uses minor units. Use BigInt throughout
intermediate calculations. For A equal to D or N use integer division.

    cumulative(A, x) = (A * x + Q / 2) / Q
    slice(A) = cumulative(A, R + q) - previously_returned(A)
    discount = slice(D)
    returnValue = slice(N)
    gross = discount + returnValue

Check prior totals against cumulative(A,R). Reject a gross numerator above signed
64-bit maximum before SQLite evaluates it. Check every amount, aggregate and stock
result before conversion to a safe integer. Never independently round gross or
reapply invoice discounts. For 0.500 m worth 51 with discount 1, two 0.250 m
returns each restore 25 net. The first consumes the one unit of discount.

## Debt and refunds

Let B be the signed invoice balance before return, V the sum of new line net values,
and F the sum of confirmed refund payments. Use the selected invoice only.

| Quantity | Formula |
| --- | --- |
| Debt reduction | min(max(B, 0), V) |
| Previously pending | max(0, -B) |
| Total refundable | max(0, V - B) |
| Newly refundable | Total refundable minus previously pending |
| Closing balance | B - V + F |

Require 0 through total refundable for F. A standalone refund requires F greater
than zero and V equal to zero. Display prior pending amounts separately and require
explicit confirmation for the selected payout. Example in EGP, a 150 sale with
70 paid has 80 outstanding. Returning 50 reduces debt to 30. Returning the remaining
100 creates a refund due of 70. Paying 20 leaves 50 pending. An unpaid full return
clears debt without moving cash. A walk-in pending refund remains on the invoice.

Accept at most ten positive safe amounts via cash, card, transfer or wallet.
Cash refunds use exact amounts with no change. Validate external transaction IDs
using checkout reference rules. Never save card credentials. Each refund is an
append-only payments row with direction refund, original sale ID and current user.
Schema 17 enforces the invoice cap. It cannot attribute a refund to a specific
original receipt or guarantee provider reversal. Require external confirmation and
reconcile uncertain outcomes before retry. Never contact providers inside SQLite.

## Atomic write protocol

1. Validate exact plain data shapes, array limits and a trimmed return reason
   of 1 to 500 visible characters. Reject extra fields, proxies, getters and holes.
   Reject an existing transaction as BUSY without ending it. Acquire BEGIN IMMEDIATE
   before mutable reads. Reauthorize and rebuild the complete plan from database rows.
2. Capture stock by variant and, when linked, getCustomerBalance. Validate the entire
   selection, expected revision, totals and refunds before inserting. Every accepted
   physical return restores inventory. Handle unsellable goods through the separate
   damage workflow. Do not silently omit the movement or automatically resell damage.
3. For each line append one positive customer_return movement with actor and reason
   in notes. Link its generated ID to one sale_items row on the original sale with
   original_item_id, copied snapshots, positive quantity and calculated amounts.
   Append confirmed refund rows only after all return lines. Preserve all history.
4. Re-read exact IDs, links, quantities, snapshots, actors, amounts, payment methods
   and stock deltas. Verify net decreases by V and paid decreases by F. For a linked
   customer replace only this invoice's contribution to owedMinor and refundDueMinor
   using the positive and negative parts of its old and new balances. Check account
   net equals owed minus refunds. Never offset unrelated invoices or write a debt row.
5. Reauthorize, commit and only then return the new revision and generated IDs.
   Roll back the owned transaction on any failure including commit failure. Quarantine
   a connection on rollback failure. Map contention to BUSY, invalid selections to
   NOT_RETURNABLE or INVALID_QUANTITY, bad payouts to INVALID_REFUND, unsafe arithmetic
   to AMOUNT_OVERFLOW and unexpected inconsistencies to FAILED. Hide SQLite details.
   Refresh stale quotes explicitly. Do not automatically replay an uncertain commit.

Schema 17 has no return header, durable operation key, separate refund reason field
or receipt-to-refund link. A separately numbered credit note, reliable retry across
devices or per-receipt reversal tracking would require additional storage.

## Implementation order

Start with invoice lookup, original-line validation and remaining quantities.
Then implement quotes, transactional returns, pending refund settlement, service
authorization and integration tests with independent employee sessions. Include
catalog changes, inactive records, permission revocation, commit failures and
concurrent final-unit returns in the production regression suite.
