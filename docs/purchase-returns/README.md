# 6.11.1 — Purchase returns and supplier refunds

This design targets Aura POS 6.10.8 and schema 19. The TypeScript contract describes future main-process operations. The oracle and SQLite tests use trusted fixtures only. No application entry point, migration or bank integration is installed.

Run `node docs/purchase-returns/verify.cjs` from the project root with Node 24.24 and the project's dependencies installed. The runner checks the contract and eight in-memory scenarios. Tests use real migrations and purchase posting with a simulated Pro administrator.

## Lookup and eligibility

Use PurchaseKey for an exact internal invoice number, purchase ID or supplier-scoped external number. Use listPurchases for candidate search. Resolve a single purchase before offering a return. Read the header, original lines, linked movements, existing returns and payments in one snapshot through purchaseHistory.readPurchase. Reject missing invoices, broken links, inconsistent arithmetic or unsafe integers. Reconcile the signed result against purchase_balances. Retain archived supplier and product snapshots for legitimate reversals. Never substitute current prices or move a return to another supplier.

A full return selects every remaining original quantity. Fail if none remain or if any line has insufficient stock. A partial return requires a nonempty selection of unique original item IDs belonging to this invoice. Reject return rows, unknown fields, duplicates and caller-supplied employees. Convert decimal text at the service boundary using the original unit precision. Accept positive safe integer scaled quantities only. The maximum per line is purchased less previously returned. Also check available stock across all requested lines by variant. Never silently reduce a request.

## Monetary rules

Use minor currency units and integer arithmetic. Let Q be original scaled quantity, b previously returned and a the new cumulative quantity. For each of the original net and allocated discount amounts M, compute

    portion(M,x) = floor((M*x + floor(Q/2)) / Q)
    returned amount = portion(M,a) - portion(M,b)

Gross is the sum of these two deltas. This matches migration 007 and assigns every rounding remainder on final return. Use BigInt intermediates and reject unsafe outputs or SQLite signed integer overflow. Allow a zero-value quantity return when rounding or a full discount warrants it. Never issue zero-value payment rows.

For signed invoice balance B and return net C, reduce debt by min(C,max(B,0)). The remaining credit creates a new refund entitlement. Total pending before receipts is max(0,C-B), including earlier unpaid refunds. Receiving R increases the signed balance to B-C+R. Later settlement uses C=0. Restrict R to the pending amount for this invoice. Report supplier debt and pending refunds separately by summing positive and negative invoice balances independently. The supplier net alone cannot authorize a refund.

| Event | Signed balance | Refund pending |
| --- | ---: | ---: |
| Purchase 528, paid 300 | 228 | 0 |
| Return one piece worth 85 | 143 | 0 |
| Return remaining goods worth 443 | -300 | 300 |
| Receive 50 cash and 100 card | -150 | 150 |
| Receive 150 wallet | 0 | 0 |

## Write protocol

1. Use the existing Pro purchase service permission checks for admin or manager, including supplier, balance and cost access. Recheck the same authenticated actor under lock and before commit. Reject malformed inputs and require a trimmed nonempty return reason. Validate refund methods, references and positive safe amounts using purchase payment rules.
2. Reject an existing caller transaction. Start BEGIN IMMEDIATE with foreign keys enabled. Use the internal reader because public getPurchase opens its own transaction. Rebuild the quote from stored data, in stable item order, and compare every field with the expected quote. For a later receipt compare the current pending amount with expectedPendingMinor. Reject stale requests and recheck inventory.
3. For each line append a negative supplier_return stock_movements row with authenticated user_id and reason in notes. Append a positive purchase_items row with the original purchase_id, original_item_id and new movement_id. Copy variant, SKU, label, unit and cost from the original. Use calculated gross and discount. Preserve all existing rows.
4. Append each actual receipt to supplier_payments with direction refund, original purchase ID, employee and method. Cash, card, transfer and wallet can be combined. An empty split leaves a pending refund on posting. A separate receive call must contain at least one payment and must never change inventory.
5. Verify invoice, movements, payments and derived balances before committing. Return generated IDs only after COMMIT succeeds. On any failure including a failed commit, roll back the owned transaction if still active. Map database errors to safe public results. Never automatically retry an uncertain commit.

## History and limitations

Schema 19 links returns per line and refunds per invoice. Display individual lines using movement time, ID, reason and actor. Use payment time and ID for receipts. Do not infer a shared return document from timestamps. A persistent return batch ID, exact receipt-to-batch allocation or durable retry key would require additional storage. Expected quotes detect stale edits but cannot guarantee exactly-once delivery. Reconcile history after a lost response.

Next implement verified invoice lookup, then quoting, transactional posting, refund settlement, history, service authorization and independent-connection integration tests.
