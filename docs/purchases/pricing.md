# Step 6.10.3 — Purchase quotes

Extract over 6.10.2 in the directory containing package.json. Replace the
purchase repository, shared purchase types and sales pricing module together.
Both sales and purchases now import the new invoicePricing.ts module.
Schema 19 remains unchanged.

## Main-process usage

```ts
import { createPurchaseRepository } from './database/purchaseRepository.ts'

const repo = createPurchaseRepository(db, permissions)
const result = repo.quotePurchase(draft)
if (result.ok) {
  const { grossMinor, discountMinor, totalMinor, lines } = result.data
  // Display the returned amounts and keep the editable draft separately.
}
```

Use the draft from Step 6.10.2. Each unitCostMinor is the negotiated invoice
cost per whole unit. The initial suggested cost can be edited. Changing the
supplier cost on a draft leaves catalog costs and retail prices intact.
Sales still check the expected selling price against the live catalog.

The repository checks the same active supplier, permissions, variants and
unit precision as draft validation and runs the calculation inside a read
snapshot. A quote creates no invoice, number reservation, payment or stock
movement. Requote after any edit. Future posting must recalculate under the
writer lock and compare the entire quote before recording anything.

## Calculations

1. Parse the decimal quantity as an integer scaled by 10 to the power of
   the unit precision. Multiply by the negotiated cost using BigInt. Divide
   by the scale and round half up once per line.
2. Subtract the line discount. Allocate the additional invoice discount
   in proportion to the remaining line amounts. Round shares down, then
   assign each remaining minor unit to the largest fractional remainder.
   Lower variant ID breaks ties. The displayed line order stays unchanged.
3. A quoted line's discountMinor includes both discounts. To display just its
   invoice share, subtract the original draft line discount by variant ID.
   The quote header discountMinor includes all line discounts and the invoice
   discount. Never resubmit combined discounts as draft discounts.
4. Verify that all net amounts are nonnegative and the line totals sum to the
   invoice total. Return only safe integer minor units. Reject calculations
   exceeding SQLite's signed integer range during posting or a later return.

### Worked example in minor units

| Item | Quantity | Cost | Gross | Line discount | Invoice allocation | Net |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Ring | 2 | 100 | 200 | 20 | 10 | 170 |
| Ribbon | 1.250 | 302 | 378 | 0 | 20 | 358 |
| Total | | | 578 | 20 | 30 | 528 |

At two currency decimal places, the total is EGP 5.28. Discounts are fixed
minor-unit amounts. A fully discounted invoice is valid. Zero-value lines
receive no extra discount.

## Handling failures

INVALID_DISCOUNT indicates an invalid or excessive discount. AMOUNT_OVERFLOW
means the receipt cannot safely be represented. Correct the input and quote
again. Never silently cap amounts. Existing draft, session and permission
errors are preserved. Calling inside an existing transaction returns BUSY.

## Local verification

```powershell
node --test tests/aura-purchase-pricing.test.mjs
npm run build
```
