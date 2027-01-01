# Step 6.10.6 — Purchase history and reconciliation

Extract over 6.10.5 at the project root. Schema 19 is unchanged.
These read-only operations belong to the main-process purchase repository.
No IPC channels or screens are added. The existing Pro permissions apply
to every call, including subsequent pages and archived supplier history.

## Find one invoice

```ts
const byId = repo.getPurchase({ purchaseId: 17 })
const byNumber = repo.getPurchase({ invoiceNo: 'PUR-000017' })
const bySupplier = repo.getPurchase({ supplierId: 2, supplierInvoiceNo: 'A1' })
```

Use exactly one selector. Invoice numbers use SQLite NOCASE equality.
A supplier's external reference needs its supplier ID because another
supplier may use the same number. Missing records return NOT_FOUND.

On success use result.data. Each detail has a summary and original invoice
lines. Names, SKU, unit code, cost, gross and discounts come from the stored
receipt. Quantity precision comes from the variant's locked unit. Each line
includes the original movement ID, returned and remaining scaled quantities
and the value returned after discounts. The original quantity stays intact.

## Search and paginate

```ts
const filter = {
  search: 'نور',
  from: '2027-01-01',
  to: '2027-01-31',
  balance: 'outstanding',
  limit: 25
} as const
const first = repo.listPurchases(filter)
if (first.ok && first.data.nextCursor) {
  const second = repo.listPurchases({ ...filter, cursor: first.data.nextCursor })
}
```

All invoice filters are optional. Use supplierId for one exact account.
Search accepts up to 120 Unicode characters and matches current and original
supplier names, internal invoice numbers and supplier references. Matching
uses literal substrings, English case folding, normalized whitespace and
common Arabic vowel mark and tatweel removal. A match on a renamed supplier
still displays its historical invoice name.

| Balance filter | Invoice balance |
| --- | --- |
| outstanding | Positive amount owed to supplier |
| refundDue | Negative amount due back to shop |
| open | Either nonzero sign |
| settled | Zero |
| Omitted | All invoices |

Dates are inclusive UTC calendar days in YYYY-MM-DD format. Invoice filters
use the purchase timestamp. Balance filters use the current balance, even
when a payment happened after the selected dates. This is not a historical
statement of balances as of the end date.

Pages use descending record ID, an exclusive cursor and a default limit of
25 (range 1–100). Use the returned nextCursor unchanged. A null cursor means
the end. Restart after changing filters. Each call uses a fresh read snapshot.
Newer IDs do not displace older rows, but settlement can change membership
in a balance filter. Refresh from page one after posting changes.

## Payments and refunds

```ts
const history = repo.listPurchasePayments({
  purchaseId: 17, direction: 'payment', from: '2027-01-01', limit: 20
})
```

Omit direction for both payment and refund entries. Use refund for money
received back. The same pagination rules apply within the selected purchase.
Dates here refer to payment timestamps. Entries include the direction,
positive amount, method, transaction reference, employee ID and timestamp.
Individual refunds are invoice-level entries without an inferred link to
any one returned item.

## Reading the money fields

All amounts are integer currency minor units. For each purchase the repository
rechecks stock movement links, gross amounts, cumulative return allocations,
payment totals and the signed SQLite purchase balance. Payment pages reconcile
the entire invoice ledger and retain only the requested window.

- purchasedMinor equals grossMinor less discountMinor.
- netMinor equals purchasedMinor less returnedMinor.
- paidMinor equals sentMinor less refundedMinor.
- balanceMinor equals netMinor less paidMinor.

returnCount counts returned item rows, not distinct return visits. paymentCount
and refundCount count entries separately. Use full invoice totals for balance
calculations, never a partial payment page. FAILED indicates unavailable or
inconsistent data. Do not display an error as zero. BUSY leaves an existing
caller-owned transaction untouched. FORBIDDEN suppresses unauthorized results.

## Verify

```powershell
node --test tests/aura-purchase-history.test.mjs
npm run build
```
