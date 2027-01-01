# Step 6.11.5 — Record supplier refunds

Apply over 6.11.4. Schema 19 remains unchanged. These main-process repository calls record receipts confirmed by staff. They do not contact banks, wallets or card processors.

## Receive money when posting

The refunds field in the posting guide now accepts zero through ten entries. An empty array leaves the refund pending. Use the exact quote reviewed by the employee. The limit is the invoice's total pending amount after the return, including any earlier unpaid refund on that invoice. The portion that reduces supplier debt is excluded.

```ts
const draft = {purchaseId:1, selection:{mode:'full'}} as const
const review = returns.quote(draft)
// After confirming a pending amount of 300 minor units and receipt of 100
if (review.ok && review.data.pendingMinor === 300) {
  const posted = returns.post({
    ...draft, expected:review.data, reason:'Wrong size',
    refunds:[
      {method:'cash', amountMinor:40, reference:null},
      {method:'card', amountMinor:60, reference:'C1'}
    ]
  })
}
```

## Collect an outstanding amount later

Use the pendingRefundMinor displayed by lookup when the employee confirmed the collection. A later receipt requires one through ten entries. It does not post another return or move inventory.

```ts
const result = returns.receive({
  purchaseId:1, expectedPendingMinor:200,
  refunds:[
    {method:'transfer', amountMinor:70, reference:'T2'},
    {method:'wallet', amountMinor:130, reference:'W3'}
  ]
})
```

Use positive safe integer amounts in minor units. Each reference is null or trimmed nonempty text up to 100 Unicode code points. Never enter payment credentials. The receipt includes the purchase ID, ordered refund IDs, amount received in this operation, signed invoice balance and remaining pending amount. For the example the first operation leaves 200 pending and the second leaves zero.

## Protection and recovery

Both paths acquire a SQLite write lock, use the authenticated employee, check every split against the remaining amount and verify the stored receipts and balances before commit. A failed posting rolls back the entire return, inventory deduction and receipts. A failed later collection leaves the earlier return intact. Supplier totals never authorize collection against another invoice.

On STALE_RECORD refresh the invoice and reconcile actual receipts before confirming another amount. INVALID_PAYMENT covers malformed or excessive splits. After a lost response check listPurchasePayments with direction set to refund. A reference is descriptive and is not a unique retry key. Never automatically resubmit an uncertain collection.

Run `node --test tests/aura-purchase-return-refunds.test.mjs` and `npm run build` from the project root.
