# Aura POS 6.8.3 | Return quotes

Extract at the project root over 6.8.2. No migration is needed.
The main-process repository exposes a synchronous read-only quote.

```ts
const found = returns.getInvoice({ invoiceNo: 'INV-000001' })
if (found.ok) {
  const { saleId, revision, lines } = found.data
  const line = lines.find(item => item.eligible)
  if (line) {
    const quote = returns.quoteReturn({
      saleId,
      expected: revision,
      selection: {
        mode: 'partial',
        lines: [{ originalItemId: line.originalItemId, quantityScaled: line.remainingScaled }]
      }
    })
    // Use quote.data only when quote.ok is true.
  }
}
```

Use `selection: { mode: 'full' }` for every remaining quantity on the invoice.
Partial requests take 1 to 100 unique original line IDs. Use the existing
parseUnitQuantity helper to convert typed quantities to scaled integers.
For three decimal places, 0.250 m is 250. Excess precision is rejected.
Enter no monetary amounts. Values returned are in integer minor units.

## Reading the quote

- grossMinor includes the slice of the stored discount. totalMinor excludes it.
  The original line discount already includes its invoice-wide allocation.
- Returned net and discount use cumulative half-up rounding with BigInt, matching
  migration 006. Each line reports the quantity, net and discount that would
  remain after this selection. A zero-value slice may restore physical stock.
- returnMinor is the sum of the selected net values. remainingNetMinor at the
  top level includes unselected lines. Neither field represents money paid out.
- debtReductionMinor applies to this invoice only. remainingDebtMinor is the
  positive debt after that reduction. newRefundDueMinor is the rest of the
  return value. refundableMinor adds previousRefundDueMinor to this new amount.
  It is the maximum total available for settlement, never an automatic payout.

For example, an invoice of 150 with 80 paid has 70 outstanding. A return
worth 100 would cancel 70 and create a refund due of 30. The remaining
invoice value would be 50. No account-wide offsets are applied.

## Safety and scope

The repository requires sales.return and invoice access. It rebuilds the
invoice within one SQLite read transaction. A new item or payment can make
a captured revision stale. On STALE_INVOICE reload the invoice and confirm
the revised selection. On BUSY retry after the current transaction ends.
An exhausted or unrelated line is NOT_RETURNABLE. Invalid quantities return
INVALID_QUANTITY. Malformed requests and duplicate IDs return INVALID_INPUT.

A quote reserves nothing and changes no stock, payment or customer balance.
The later posting path must revalidate the revision and calculate from the
locked invoice again before writing. No IPC or renderer changes are included.

## Verify

    node --test tests/aura-returns-repository.test.mjs
    npm run build
