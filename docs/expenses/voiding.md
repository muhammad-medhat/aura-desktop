# Step 6.12.5 — Void a recorded expense

Apply over 6.12.4. The main-process expense repository uses the existing schema 19. Only authorized Pro administrators and managers can void an expense.

```ts
const expenses = createExpenseRepository(db, permissions)
const selected = expenses.get(42)
// After the employee reviews this expense and confirms cancellation
if (selected.ok && !selected.data.voidInfo) {
  const result = expenses.voidExpense({id:selected.data.id, reason:'Duplicate receipt'})
  if (result.ok) {
    const {recordedBy, voidInfo} = result.data
  }
}
```

Send only the positive expense ID and a mandatory single-line reason, up to 500 Unicode code points after trimming. The repository takes the employee identity from the session and the UTC timestamp from SQLite. It returns the original entry with voidInfo.by, voidInfo.at and voidInfo.reason populated.

History defaults to posted entries. Use history({status:'voided'}) or history({status:'all'}) to include cancellations. The original amount, category ID, description, reference, business date, recording employee and creation time stay intact. Archived categories and disabled original recorders do not prevent an authorized correction.

The daily totals view excludes voids. For example, voiding 1250 from a cash group of 1295 leaves 45 on the original business date. The operation does not create a credit on today's date, initiate an external refund or change inventory. To correct an inaccurate expense, record a new entry separately after the void succeeds. Schema 19 does not support unvoiding.

The repository owns a BEGIN IMMEDIATE transaction. It checks the original row, updates only an unvoided expense, reads the stored audit fields and verifies the exact change in posted expenses for that date, category and payment method. Before committing it verifies the same active login. A failure rolls back the transaction. A caller-owned transaction stays open.

- INVALID_INPUT or INVALID_REASON indicates an invalid request.
- NOT_FOUND indicates an unknown expense ID.
- ALREADY_VOIDED preserves the first cancellation. Refresh the details.
- FORBIDDEN means the login or permissions failed verification.
- BUSY indicates an existing transaction or database contention.
- FAILED covers unexpected storage or reconciliation errors. Check the expense before retrying.

Run `node --test tests/aura-expense-void.test.mjs` and `npm run build` from the project root. The concurrency test uses separate logins and SQLite connections in a temporary directory.
