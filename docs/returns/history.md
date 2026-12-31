# Aura POS 6.8.6 | Returns and refunds history

Extract the four files at the project root over 6.8.5. Schema 17 stays
unchanged. This is a read-only main-process repository API. There are no
renderer or IPC changes.

## Search and page

Use the repository from invoice-lookup.md. An empty filter lists recent
activity across all invoices. Both Standard and Pro require sales.return
and invoices.all. The same authenticated employee must retain access
until the read completes.

```ts
const filter = {
  invoice: { invoiceNo: 'INV-000001' },
  from: '2026-12-01',
  to: '2026-12-31',
  limit: 25
}
const first = returns.listHistory(filter)
if (first.ok && first.data.nextCursor) {
  const next = returns.listHistory({ ...filter, cursor: first.data.nextCursor })
}
```

All filters are optional and combine with AND.

| Field | Meaning |
| --- | --- |
| invoice | One positive saleId or an exact invoiceNo, trimmed with SQLite NOCASE matching |
| kind | return for merchandise or refund for an individual payout |
| employeeId | Employee who handled the return or payout |
| from, to | Inclusive UTC event dates in YYYY-MM-DD format, either end optional |
| limit | 1–100 events, default 25 |
| cursor | Pass nextCursor unchanged with the same search filters |

Each response includes items, invoices, more and nextCursor. No matches
produce empty arrays and a null cursor. Dates refer to event time, which
can differ from the original sale date. SQLite timestamps have second
precision and use UTC. Convert for local display. UTC day boundaries may
differ from the shop's local business day.

## Interpret the events

- Identify events by kind and id together. Each returned item and each
  refund payment occupies one row. A two-line return with three payout
  methods therefore yields five rows. Ordinary checkout receipts are excluded.
- A return identifies its original item, stock movement, historical SKU,
  product label, unit, quantity, price, gross, discount and net value.
  Divide quantityScaled by 10 raised to decimalPlaces. The reason comes
  from the stock movement and can be null for older entries.
- A refund identifies its method and paid amount. Schema 17 associates
  payments with the invoice. It has no reliable direct link to a return
  batch or a separate payout reason. Do not infer either from timestamps.
- Employee IDs come from the stock movement or payment. Display names
  are read from the current employee record and can change after renaming.
  Internal costs, customer contacts and external payment references are omitted.

## Invoice totals

Match each event to its summary by saleId. Each invoice appears once in
the page's invoices array. Summaries cover the whole invoice as of this
read, including events outside the date range. Do not add invoice totals
across pages. Sum event amounts for activity within a filter.

returnedMinor is the cumulative net merchandise value returned.
refundedMinor is the sum of actual payouts. A positive balanceMinor is
customer debt. A negative balance means a refund is due. refundDueMinor
is always nonnegative. For example, a 150 sale with 70 paid and a full
return has 70 pending. Paying 20 reduces that to 50.

## Consistency

Each page reads one SQLite snapshot. Events sort newest first, with
refunds before returns on equal timestamps, then descending ID. This
tie-breaker gives a stable order within a second. The first page captures
both ledgers' maximum IDs. Later inserts stay outside that traversal.
Start again without a cursor to refresh events or change search filters.
Invoice balances and display names refresh on each page. Treat cursors
as navigation data only. History checks permissions on every call.

## Verify

    node --test tests/aura-returns-repository.test.mjs
    npm run build

The tests use disposable databases. Coverage includes split payments,
delayed payouts, invoice isolation, UTC boundaries, tied timestamps,
concurrent inserts, invalid filters, restricted sessions and corruption.
