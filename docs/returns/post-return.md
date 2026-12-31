# Aura POS 6.8.4 | Record a return

Extract these four files over 6.8.3 at the project root. No schema change.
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

Use an empty refunds array. Nonempty arrays fail with INVALID_REFUND.
This step records merchandise received and the resulting balance. No
money moves. A later payout must use a separate validated refund operation.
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
reads the latest invoice and validates both revision IDs, quantities and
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
