# Step 6.11.3 — Purchase return quotes

Create the main-process repository with createPurchaseReturnRepository(db, permissions). Call quote with one draft. It uses the same session checks and read transaction as lookup. It never posts movements, returns or payments.

```ts
const allRemaining = returns.quote({purchaseId:1, selection:{mode:'full'}})
const some = returns.quote({
  purchaseId:1,
  selection:{mode:'partial', lines:[{itemId:2,quantityScaled:625}]}
})
if (some.ok) {
  const {creditMinor, debtReductionMinor, newRefundMinor, pendingMinor} = some.data
}
```

Use original purchase item IDs. For a unit with three decimal places, 625 means 0.625 units. Convert user-facing numbers using parseUnitQuantity with the original line precision before calling the repository. A partial selection accepts 1–100 unique original lines. Full selects all remaining quantities. Either mode rejects insufficient stock without reducing the request. The result is in original item order.

For each original line, calculate the cumulative share of net and allocated discount separately, rounding half up in integer arithmetic. Subtract the previous cumulative shares and sum the two deltas for gross. This matches migration 007, including ties and zero-credit slices. The final slice consumes the exact residual.

- creditMinor is the total value returned after discounts.
- remainingMinor is the unreturned discounted value after the proposed return. At invoice level it includes unselected items.
- debtReductionMinor applies only to the selected purchase's positive balance.
- newRefundMinor is the additional amount the supplier owes from this return.
- pendingMinor includes earlier outstanding refunds after receipts already recorded.
- balanceBefore and balanceAfter are signed minor units. A negative value indicates a supplier refund due.

For example, a purchase of 528 with 500 paid has 28 outstanding. Returning 85 clears 28 and creates a refund of 57. If 30 is then collected, the next credit of 85 creates 85 more and brings pending refunds to 112.

A quote is a snapshot. Recompute it under the posting transaction before accepting a return. A quote does not reserve inventory or authorize any receipt.

Run `node --test tests/aura-purchase-return-quote.test.mjs` from the project root.
