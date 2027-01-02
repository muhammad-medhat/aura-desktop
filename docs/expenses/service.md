# Step 6.12.7 — Expense management service

Apply over 6.12.6. Create the service in the main process using the application's SQLite connection and trusted permission service. This update exposes two additional action names through the existing permission list. It adds no renderer screens, expense IPC handlers or licensing changes.

```ts
import { createExpenseService } from './services/expenseService.ts'

const expenses = createExpenseService(db, permissions)
const result = expenses.record({
  categoryId: 1, expenseDate: '2027-01-02', amount: '١٢٥٫٥٠',
  method: 'cash', description: 'إيجار', reference: null
})
if (result.ok) {
  const { id, recordedBy, amountMinor } = result.data
}
```

## Permissions

Every operation requires an authenticated, active Pro administrator or manager with expenses.manage. The current policy enables Pro in development preview only. Both management roles receive all three grants in Pro. They are checked separately so a missing grant can never be substituted with another. This does not add a per-user permission editor.

| Methods | Additional grants |
| --- | --- |
| listCategories, getCategory, createCategory, renameCategory, setCategoryActive | None |
| record | None. Returns the new receipt to its recorder. |
| get, history, summarize | expenses.financial |
| voidExpense | expenses.financial and expenses.void |

The service binds each operation to the same login object, employee ID and role. Replacing a login invalidates the in-flight call even for the same user. The repository checks the live user row and session inside its transaction. It verifies permissions again before committing a write and after completing a read. A denied request returns FORBIDDEN. Locked, signed-out, inactive and forced-password-change sessions cannot access expenses.

## Input and output

- Use the contracts in src/shared/expenses.ts. Pass only the declared data fields. The recorder and cancelling employee come from the session. An employeeId filter only narrows results.
- Use either amountMinor as a positive safe integer or amount as decimal text. Arabic, Persian and Western digits and the decimal separators . and ٫ are supported. The text form uses currency.decimal_places inside the write transaction, with 0–3 supported. At precision 2 the example stores 12550. Excess decimals, nonpositive amounts and unsafe values are rejected. Both fields together are invalid.
- For edits, submit the category snapshot previously displayed. On STALE_RECORD reload the category before confirming changes. Inactive categories remain in history.
- Send only id and reason to voidExpense. A successful void preserves the original receipt and corrects the original day's total. An ALREADY_VOIDED result leaves the first cancellation untouched.
- History is paged. Summaries cover all matching posted entries and exclude voids. All returned amounts use integer minor units.
- A record request has no unique retry token. Check history before retrying an uncertain write.

## Verification

Run `node --test tests/aura-expense-service.test.mjs` and `npm run build` from the project root. Tests use disposable SQLite databases.
