# Step 6.12.1 — Expense management repository design

Target Aura POS 6.11.8 and schema 19. This package contains a proposed synchronous main-process contract, a small design model and tests against the existing migrations. No application module imports the model. No database migration, IPC endpoint, payment processor or screen is added.

## Verify the design

Run `node docs/expenses/verify.cjs` from the project root with Node 24.24 and existing project dependencies installed. The runner type-checks repository.contract.ts and runs ten in-memory tests. The final message is `PASS Step 6.12.1 expense repository design checks.`

The reference model only exercises recording, filtering, totals, voiding and authorization on disposable fixtures. Its assertions and internal grouping maps are test aids. Production methods will return the typed results in the contract. Category editing, production input hardening, pagination and multi-connection concurrency tests belong to the implementation steps.

## Scope and storage

Record operating costs already paid by the shop. For example, record a monthly internet bill here. Record merchandise acquired for resale through purchases and its supplier payments. Recording the same supplier payment as an expense would double-count cash outflow. Expense operations never write stock movements, purchases, sales or contact balances. Do not infer unpaid liabilities, recurring schedules, currency conversions or transfers from these tables.

| Existing source | Use |
| --- | --- |
| Migration 008, expense_categories | Stable IDs, active flag, Arabic and English labels |
| Migration 012 | Ten initial bilingual categories shared by both editions |
| expenses | One payment method, one amount, shop business date, author and optional void metadata |
| users and roles | Author, voiding employee, current display labels and live authorization |
| expense_daily_totals | Posted totals by business day, category and method, without employee IDs |
| currency.code and currency.decimal_places | Formatting for the shop's configured currency |

### Categories

Require at least one trimmed name. Represent a missing translation as null. Proposed input limit is 100 Unicode code points per label. Reject invisible-only names, control characters and unknown fields. Reserve labels on inactive records. Respect SQLite's separate unique constraints, including ASCII NOCASE on English. Use normalized bilingual search keys for literal substring search, keeping stored labels intact. Do not silently merge Arabic spelling variants.

List active categories by default and allow inactive or all for management. Resolve display labels using the requested language and then the available translation. On rename or status change, compare the supplied expected category with the current row under the writer lock. Return STALE_RECORD on mismatch. Map a competing unique constraint violation to DUPLICATE_CATEGORY. Deactivate instead of deleting. Existing expenses remain visible and voidable. Reactivation permits new expenses.

Historical records use stable category and employee IDs. Display names are current labels because the schema has no historical name snapshots. Rename only to correct a label. Create a new category and archive the old one when its meaning changes.

### Recording and correction

1. Accept exactly categoryId, expenseDate, amountMinor, method, description and reference. Validate plain data before reading properties. Reject getters, proxies, forged author IDs, timestamps and void metadata.
2. Validate a real YYYY-MM-DD business date, including leap years. The shop supplies this date. Do not derive it by truncating the UTC timestamp. The contract allows backdated entries and does not invent a business-day closing policy.
3. Convert decimal money text at the service boundary using configured precision and integer arithmetic. Support Arabic and English digits. Reject excess precision, zero, negatives, exponent notation, unsafe integers and unsupported methods. Keep a single shop currency and precision for the ledger since rows have no currency snapshots.
4. Require an active category. Accept cash, card, transfer or wallet. Each row has one method. Split-payment grouping would need an explicit link. Require a trimmed description up to 500 code points and either null or a trimmed reference up to 100. Never store payment credentials. A reference is optional and not unique.
5. Insert once with the authorized employee ID. Let SQLite supply the ID and UTC creation timestamp. Read back and verify the stored row before committing. Never automatically retry an uncertain commit. Reconcile against history first because identical legitimate expenses can recur.

A correction is a single void followed by a separate replacement if needed. Show the original row before confirmation. Require a visible reason up to 500 code points. Update only voided_by, voided_at and void_reason where the ID matches and voided_at is null. Require one changed row. Distinguish NOT_FOUND from ALREADY_VOIDED. Preserve all original values. A second void, physical deletion, in-place financial edit or replacement must fail. Schema 19 has no replacement link or unvoid action.

### History and financial summaries

Use inclusive expense_date boundaries, with either endpoint optional. Reject reversed or impossible dates. Combine filters with AND. employeeId filters the recording employee. Use status posted by default and allow voided or all for history. Detail includes the original employee and any voiding employee. Historical reads must include archived categories and disabled employees. Exclude credentials, session data and other private user fields.

Sort by expense_date DESC, id DESC. Use a default page of 25 with an allowed range of 1–100. Bind each cursor to the validated filter values and status. Validate date and positive ID, then apply the parameterized predicate below in addition to the same filters.

```sql
AND (expense_date, id) < (?, ?)
ORDER BY expense_date DESC, id DESC
LIMIT ?
```

Fetch one extra row to detect a following page. Build the cursor from the last returned row. Use null at the end. Each page gets a fresh snapshot. A cursor conveys no permissions.

Summarize the entire matching period independently of history pagination. Always exclude voided rows. A later void removes its amount from the original business day's current total. This is not an as-of audit reconstruction. Read the posted rows once per snapshot and group by day, category ID, method and author ID. Return counts and minor-unit totals. For empty results return zero and empty groups. Use checked integer or BigInt accumulation. Return AMOUNT_OVERFLOW before unsafe conversion and never return partial totals. Reconcile each grouping to the grand total. Do not add different groupings together. The daily view is suitable for independent reconciliation without an employee filter.

Example with two currency decimals, in minor units

| Entry | Method | Amount | Included |
| --- | --- | ---: | ---: |
| Internet | card | 12500 | 12500 |
| Transportation | cash | 3500 | 3500 |
| Duplicate transportation, voided | cash | 3500 | 0 |
| Posted total | | | 16000 |

The displayed total is 160.00 EGP with the default currency settings. It measures paid operating expenses only.

## Authorization and transactions

Use the existing expenses.manage permission for every category, detail, history, summary and write operation. It requires a Pro administrator or manager. Deny cashiers, Standard users, locked or logged-out sessions, forced password changes and inactive or mismatched accounts. The current policy permits Pro through development preview only. Packaged builds remain Standard until verified licensing is implemented. Shared tables and seeded data do not confer access.

Capture the authenticated login before processing an operation. Verify the same session object, ID and role plus the current users and roles rows under lock. Derive author and voiding employee from that identity. Never trust renderer-provided permissions. Enforce authorization before revealing validation, existence or financial results.

- Keep foreign keys enabled. Refuse caller-owned transactions with BUSY and leave them intact.
- Own BEGIN IMMEDIATE for writes. Recheck category, current status and authorization under the lock. Verify resulting data and the original login again immediately before commit. Roll back any owned transaction on failure, including a deferred failure at commit.
- Use BEGIN for multi-query reads. Recheck access after closing the snapshot before releasing data. Bind all values and whitelist any dynamic SQL identifiers.
- Return safe operation errors. Never expose raw SQL, stack traces, credentials or private diagnostics.

## Implementation sequence

1. Implement bilingual category creation, search, editing and archival.
2. Record paid expenses with validation and employee attribution.
3. Add detail, filters and cursor history.
4. Implement single void and correction safeguards.
5. Add reconciled financial summaries.
6. Expose the Pro service and verify session boundaries.
7. Exercise concurrent writes, rollback, authorization and full regression.
