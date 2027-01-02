# Step 6.12.6 — Expense financial summaries

Apply over Step 6.12.5. The main-process expense repository uses schema 19 and the existing expenses.manage permission. This update adds no renderer or IPC endpoint.

```ts
const expenses = createExpenseRepository(db, permissions)
const result = expenses.summarize({from:'2027-01-01', to:'2027-01-31'})
if (result.ok) {
  const {count, totalMinor, byDay, byMonth, byCategory, byEmployee, byMethod} = result.data
}
```

Call summarize() for all posted expenses. Optional filters are from, to, categoryId, employeeId, method and search. Combine them as in history. Dates are inclusive shop business dates in YYYY-MM-DD format. The employee is the original recorder. Search uses the same bilingual literal matching as history. Pagination, sorting and status overrides are rejected. A report always covers the full matching period and excludes voids.

## Reading the report

Every breakdown has a count and totalMinor per group. Each breakdown independently reconciles to the same grand total. Never add totals across different breakdowns. With two currency decimals, 12500 minor units represent 125.00. The report does not convert currencies or include supplier purchases.

| Field | Group and order |
| --- | --- |
| byDay | date, earliest first |
| byMonth | month in YYYY-MM, earliest first |
| byCategory | category object, ascending category ID |
| byEmployee | employee ID and display name, ascending employee ID |
| byMethod | method code, alphabetical |

Empty results have zero count, zero total and five empty arrays. Days and months without matching expenses are omitted. Partial months include only the selected dates. Archived categories and disabled employees remain in historical results with current display labels. A subsequent void removes the expense from its original period on the next report.

## Financial safeguards

The read transaction streams the matching rows, verifies amounts and employee and category links, accumulates the grand total with BigInt and checks all five breakdowns. AMOUNT_OVERFLOW means the total cannot be returned as a safe integer. When neither employee nor search filtering is requested, the repository also verifies every matching date, category and method combination against expense_daily_totals. That view has no employee or text fields. Inconsistent data yields FAILED without partial totals. Session and role checks run again before releasing financial data.

Run `node --test tests/aura-expense-summary.test.mjs` and `npm run build` from the project root.
