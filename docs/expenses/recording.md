# Step 6.12.3 — Record a paid expense

Apply over 6.12.2. The main-process repository uses the existing database, permission service and schema 19. No migration or new IPC endpoint is required.

```ts
const expenses = createExpenseRepository(db, permissions)
const result = expenses.record({
  categoryId: 1,
  expenseDate: '2027-01-02',
  amountMinor: 12500,
  method: 'transfer',
  description: 'إيجار المحل',
  reference: 'TR-001'
})
if (result.ok) {
  const {id, category, recordedBy, createdAt} = result.data
}
```

Use the category ID selected from listCategories. The repository checks it again under the SQLite write lock. Missing and inactive categories return NOT_FOUND and INACTIVE respectively.

- Supply the shop's calendar date in YYYY-MM-DD format. Backdated entries are allowed. SQLite sets the separate creation timestamp in UTC.
- Supply positive integer minor units. With two currency decimals, 12500 represents 125.00 EGP. Do not pass major-unit decimals or formatted money strings.
- Choose one method per entry from cash, card, transfer and wallet. The call records an operating cost already paid and never initiates a transfer.
- Provide a visible single-line description of up to 500 Unicode code points and a reference of up to 100 or null. Outer whitespace is trimmed. Never include card credentials. References may repeat.
- The six fields shown are required. The repository derives the author from the authenticated Pro administrator or manager. Additional fields, including employee IDs, are rejected.

The repository verifies the inserted row and the same active login before commit. An error rolls back the owned transaction. BUSY preserves an existing caller transaction. Do not automatically retry a request with an unknown outcome because the schema has no unique request token. Recording does not move stock or update purchases, supplier balances or sales.

Run `node --test tests/aura-expense-recording.test.mjs` and `npm run build` from the project root.
