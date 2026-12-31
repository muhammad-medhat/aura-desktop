# Aura POS 6.8.2 | Invoice lookup for returns

Extract at the project root over 6.8.1. The repository is read-only and requires
schema 17. The design fixture from 6.8.1 supplies test returns only. Production
reads use the SQLite database and the current permission service.

## Main-process API

```ts
import { createReturnsRepository } from './returnsRepository.ts'

const returns = createReturnsRepository(db, permissions)
const byNumber = returns.getInvoice({ invoiceNo: 'INV-000001' })
const byId = returns.getInvoice({ saleId: 1 })
```

Supply one key. Number lookup trims outer spaces and uses the invoice index's
SQLite NOCASE comparison. ASCII case is ignored. Punctuation and leading zeros
are significant. There is no wildcard or substring search. Use positive safe
integer IDs. A missing invoice returns NOT_FOUND.

Require sales.return and invoice access in the same session. Management has
return access in Standard and Pro. Cashiers cannot retrieve return details.
The read owns a single snapshot and returns BUSY inside a caller transaction.
Every lookup rechecks authorization before releasing data.

## Interpreting a successful result

- Read result.data.lines in original item order. Use originalItemId as the
  selection key. A returned row never becomes a new selectable item.
- Divide scaled quantities by 10 raised to decimalPlaces for display.
  soldScaled minus returnedScaled equals remainingScaled. For example,
  500 minus 250 at precision 3 leaves 0.250 m.
- Each line uses the stored SKU, label, unit code, price, original discount
  and original net. Precision comes from the locked variant and unit.
  Renaming or deactivating catalog records does not rewrite invoice history.
- eligible means physical quantity remains. A fully discounted line can
  be eligible. A fully returned invoice remains readable with eligible false.
- remainingNetMinor is the value of returning the entire remaining line.
  remainingDiscountMinor is the unused portion of its allocated discount.
  A partial selection requires a new cumulative calculation in Step 6.8.3.
- balanceMinor equals netMinor minus paidMinor. refundDueMinor is the
  pending payout on the existing invoice before any new return. A positive
  balance indicates debt. Do not use account-wide balances to infer payouts.
- Preserve revision for a later quote. Reads reserve nothing. The write path
  must check the revision again under its own write lock.

Malformed keys return INVALID_INPUT. Empty headers return NOT_RETURNABLE.
Inconsistent stock links, amounts, snapshots or balances fail closed.
The projection excludes costs, customer details and payment references.
No renderer, IPC or write operation is added.

## Verification

    node --test tests/aura-returns-repository.test.mjs
    npm run build

Tests use disposable databases. Corruption tests deliberately modify only
their own temporary fixtures.
