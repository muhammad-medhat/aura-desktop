# Step 6.10.5 — Supplier payments

Extract over 6.10.4 at the project root. Schema 19 remains unchanged.
This main-process repository records payments already made to a supplier.
It does not contact banks, initiate transfers or charge cards or wallets.

## Record an initial split and settle the remainder

In this example a reviewed invoice totals 528 minor units (EGP 5.28 when
the currency uses two decimal places). Pass the quote shown to the operator
and its corresponding editable draft.

```ts
const posted = repo.postPurchase({
  draft,
  expected: reviewedQuote,
  payments: [
    { method: 'cash', amountMinor: 100, reference: null },
    { method: 'card', amountMinor: 200, reference: 'POS-01' }
  ]
})
// After the remaining payments have actually been made and confirmed
if (posted.ok && posted.data.balanceMinor === 228) {
  const settled = repo.payPurchase({
    purchaseId: posted.data.purchaseId,
    expectedBalanceMinor: posted.data.balanceMinor,
    payments: [
      { method: 'transfer', amountMinor: 200, reference: 'BANK-02' },
      { method: 'wallet', amountMinor: 28, reference: 'W-03' }
    ]
  })
  // On success paidMinor is 528 and balanceMinor is zero.
}
```

## Input and balance rules

- Use cash, card, transfer or wallet. Supply a reference field on every part.
  Use null or a trimmed transaction reference of 1–100 Unicode characters.
  Do not store payment credentials, PINs or full card numbers.
- Each amount is a positive safe integer in currency minor units. Initial
  posting accepts 0–10 parts. An empty list leaves the entire amount payable.
  A free invoice requires an empty list. Later settlement accepts 1–10 parts.
- The combined amount may cover part or all of the current invoice debt.
  Cash is the amount actually applied. There is no change, supplier advance,
  overpayment or allocation against another invoice.
- Read the selected invoice balance from supplier purchase history. Use its
  positive balanceMinor as expectedBalanceMinor. Never substitute the net
  balance for the entire supplier. Returns reduce the amount owed. A negative
  balance requires a separate incoming refund operation.
- paidMinor is cumulative payments sent less refunds received. balanceMinor
  is discounted purchases less returns less paidMinor. The original invoice
  and received stock are unchanged during later settlement.

## Authorization and recovery

The existing purchase permissions and session checks apply. The employee ID
comes from main. All parts share the invoice transaction or one new settlement
transaction. Before committing, the repository verifies the stored payment
count, sent and refunded amounts, invoice totals, balance and account limits.
An error in any part rolls back the whole operation. During initial posting,
this also rolls back the number, invoice, items and movements.

STALE_RECORD means the current invoice balance differs from the expected
amount. Reload history and review the transaction. INVALID_PAYMENT covers
invalid parts and overpayment. BUSY means another writer or the caller owns
a transaction. Check the ledger before retrying an uncertain result.
Payment references are descriptive and do not guarantee unique processing.
A transaction rollback affects local records only. Reconcile any external
transfer separately before attempting another one.

## Verify with Node 24

```powershell
node --test tests/aura-purchase-payments.test.mjs
node tests/purchase-payment-race.mjs
npm run build
```

The race test uses six independent connections to a temporary SQLite store.
They read the same open balance before starting. Only one split settlement
may succeed. The five stale requests must leave no additional payments or stock.
