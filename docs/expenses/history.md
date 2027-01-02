# Step 6.12.4 — Expense retrieval and history

Apply over 6.12.3. The existing main-process createExpenseRepository now provides get and history. Both require expenses.manage, use a read transaction and recheck the authenticated login before returning data. Schema 19 is unchanged.

```ts
const expenses = createExpenseRepository(db, permissions)
const detail = expenses.get(42)
const filter = {
  search:'إيجار', from:'2027-01-01', to:'2027-01-31',
  status:'all', order:'desc', limit:25
} as const
const first = expenses.history(filter)
if (first.ok && first.data.nextCursor) {
  const second = expenses.history({...filter, cursor:first.data.nextCursor})
}
```

- get takes a positive expense ID and includes voided records. NOT_FOUND indicates a missing ID. Each expense includes the category, original employee, local business date, amount in minor units, method, description, reference and UTC creation time. voidInfo is null or contains the voiding employee, time and reason. Employee data is limited to ID and current display name.
- history defaults to posted expenses. active is a synonym for posted. Use voided or all to include cancellations. Status applies to expenses independently of whether a category or employee is still active.
- Combine categoryId, employeeId, method, from, to and search. employeeId selects the original recorder. Methods are cash, card, transfer and wallet. Dates are inclusive YYYY-MM-DD shop dates.
- Search matches literal substrings in descriptions, references, both category names, employee display names and void reasons. It normalizes case, whitespace, common Arabic vowel marks, tatweel and Arabic, Persian and Western digits. Omit search when the search box is empty. The maximum is 120 code points.
- Results use the business date and then expense ID, newest first. Set order to asc for oldest first. Page size defaults to 25 and ranges from 1 to 100. Pass nextCursor unchanged with the same filters and order until null.
- The cursor remembers the highest ID at the start. Newly recorded expenses, even backdated ones, appear after restarting the search. Each request reads a fresh snapshot. Voids and changes to live category and employee labels can still affect matching rows. Refresh after a change.

This update reads existing void records. The void operation itself is planned for 6.12.5. No renderer or IPC changes are included.

Run `node --test tests/aura-expense-history.test.mjs` and `npm run build` from the project root.
