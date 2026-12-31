# Aura POS 6.8.5 | Record a return

Extract these four files over 6.8.4 at the project root. No schema change.
Use the main-process repository from invoice-lookup.md. The shared types
in src/shared/returns.ts describe the currently implemented operations.

## Submit a confirmed quote

Keep the selection and revision from the quote reviewed by the operator.
Pass them to postReturn only after the operator confirms the physical return.
This example assumes a successful quote, its exact selection and a reason.

```ts
const result = returns.postReturn({
  saleId: quote.saleId,
  selection,
  expected: quote.revision,
  reason,
  expectedReturnMinor: quote.returnMinor,
  expectedRefundableMinor: quote.refundableMinor,
  refunds: []
})
```

An empty refunds array leaves the entire amount pending. To record
confirmed payouts with the return, replace that array with one to ten
refunds. For example, to pay 700 minor units on an invoice with 1000
refundable, use the following array. The remaining 300 stays pending.

```ts
const refunds = [
  { method: 'cash', amountMinor: 200 },
  { method: 'card', amountMinor: 500, reference: 'TX-845' }
] as const
```

## Settle an existing refund

Read the invoice again after each successful operation. Show the amount
to the operator before confirmation. For the example above, the following
would settle the remaining 300 without returning merchandise a second time.
Here invoice is the reviewed data from a successful getInvoice call.

```ts
const payout = returns.postRefund({
  saleId: invoice.saleId,
  expected: invoice.revision,
  expectedRefundableMinor: invoice.refundDueMinor,
  refunds: [
    { method: 'transfer', amountMinor: 100, reference: 'BANK-20' },
    { method: 'wallet', amountMinor: 200, reference: 'W-10' }
  ]
})
```

A standalone settlement requires at least one payment. Each amount must be a
positive safe integer in minor units. Cash uses the exact payout amount and
has no reference or change. Electronic methods accept optional external
transaction IDs up to 100 code points. Avoid sensitive payment data. The
validator rejects control characters and card-number-shaped numeric values.
The ceiling is the selected invoice's outstanding refund, including any new
entitlement after debt reduction for a combined return. There is no
customer-wide pooling or original-method matching.

Each payout creates a payments row with direction refund and the signed-in
employee. The result reports paymentIds, refundedMinor and the new revision.
Standalone settlements have no new returnItemIds and returnedMinor is zero.
The repository validates the amounts, actors, methods, references, number
of writes, invoice and customer balances before committing. It rolls back
the database transaction on any failure, including a rejected split payment.
The write count assumes schema 17. Revisit it when adding audit triggers.

## External payments

The repository records confirmed payments. It does not send money or
contact a bank, wallet or card processor. SQLite rollback cannot reverse
an external payment. Reconcile against provider records before retrying a
failed or uncertain operation. A reference is not an idempotency key.

## Reading the result

A positive balanceMinor means debt remains. A negative value means the
invoice has a pending refund, including any earlier unpaid refund.
The returnedMinor field measures the net value of goods received.
The result includes the original sale ID, newly inserted return item IDs
and the updated revision. No unit costs or private customer details are sent.

## Data and permissions

Standard and Pro require sales.return plus access to the original invoice.
The repository takes the employee from the authenticated session. It trims
the mandatory reason and validates up to 500 Unicode code points. Each
positive customer_return movement records that reason and employee. Each
return line references its original sale item and new stock movement. SQLite
copies the original SKU, label, unit, price and cost from the invoice.
Disabled items remain disabled. All accepted units go back into stock.
Handle damaged items through the inventory damage workflow.

The write transaction acquires BEGIN IMMEDIATE, checks the session again,
reads the latest invoice and validates both revision IDs, any quantities and
expected totals. It verifies movement and line links, restored quantities,
invoice totals and customer debt and refund changes before commit. A failure
rolls back the entire operation. Caller-owned transactions remain untouched.

## Retry rules

BUSY indicates contention or an existing transaction. On STALE_INVOICE,
reload the invoice and review changes before confirming a fresh quote.
A successful return changes the revision, so replaying the same request
cannot restore stock again. A fresh revision permits a legitimate additional
partial return. Schema 17 has no durable operation key. If a response is lost,
inspect the invoice and stock history before resubmitting. Never automatically
refresh the revision and replay a return.

## Verification

    node --test tests/aura-returns-repository.test.mjs
    npm run build

The tests use disposable SQLite databases and simulated employee sessions.
They include independent connections, a forced second-line failure, unexpected
stock changes, revoked authorization and deferred failure at commit.
No renderer or IPC handler is added.
