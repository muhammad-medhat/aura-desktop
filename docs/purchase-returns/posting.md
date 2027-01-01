# Step 6.11.4 — Post a purchase return

Apply over Step 6.11.3 with schema 19. The main-process repository now supports post. The caller supplies the exact quote the employee reviewed, original item IDs, a reason and an empty refunds array. No payment is received in this step.

```ts
import { createPurchaseReturnRepository } from '../database/purchaseRepository.ts'

const returns = createPurchaseReturnRepository(db, permissions)
const draft = {
  purchaseId: 1,
  selection: { mode: 'partial', lines: [{ itemId: 2, quantityScaled: 625 }] }
} as const
const review = returns.quote(draft)
// After the employee confirms this specific quote
if (review.ok) {
  const result = returns.post({
    ...draft, expected: review.data, reason: 'Incorrect size', refunds: []
  })
  if (result.ok) {
    const {returnItemIds, movementIds, balanceMinor, pendingMinor} = result.data
  }
}
```

Use selection `{mode:'full'}` for all remaining quantities. At three decimal places, 625 means 0.625 units. The reason must contain visible text, at most 500 Unicode code points after trimming, without control characters or line breaks.

## Transaction behavior

The repository verifies the session and purchase permissions, obtains a BEGIN IMMEDIATE lock, checks the employee again and reads the invoice and stock under that lock. It calculates a fresh quote and compares every submitted amount and line, including previously returned quantities.

Each line appends a negative supplier_return movement with the authenticated employee and trimmed reason. Its positive purchase_items row references the movement, original item and original invoice. The original SKU, item name, unit and cost survive subsequent catalog edits. Existing rows remain intact.

The repository checks the resulting quantities, movement links and invoice balance before commit. It rechecks the employee and permissions. A failure rolls back this operation. When the caller already owns a transaction, the repository returns BUSY and leaves it open.

The receipt lists return item and movement IDs in matching order. A positive balanceMinor is still payable. A negative balance indicates a refund due. pendingMinor includes earlier uncollected refunds. The supplier balance view reflects the change automatically.

## Duplicate handling

Repeated item IDs in one request are invalid. Reusing an accepted quote fails because the original quantity, prior returns or balance changed, even for zero-credit slices. A newly confirmed quote for another eligible quantity is a separate return. On an uncertain result, check invoice and movement history before creating a new quote. Schema 19 has no persistent request token or return batch ID.

## Verification

Run `node --test tests/aura-purchase-return-post.test.mjs` and `npm run build` from the project root. The tests use temporary SQLite databases and include independent writers, rollback, snapshot checks and permission revocation.
