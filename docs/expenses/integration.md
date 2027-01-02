# Step 6.12.8 — Expense integration and regression tests

Extract the update into the Aura POS project folder containing package.json after Step 6.12.7. Keep the existing docs, scripts and tests directories. The patch adds four files and leaves application code, licensing and migrations unchanged.

Run the focused tests from the project root with Node.js 24.24.0 and the project dependencies installed.

```powershell
node --test tests/aura-expense-integration.test.mjs
```

Run the full check before committing.

```powershell
node scripts/verify-expenses.cjs
```

The verifier checks for all seven expense suites and both workers, validates the expense design contract, then runs the existing verification chain including the production build and all discovered test files. A successful run ends with the Step 6.12.8 PASS message. If a nested verifier fails, look for the first failed check above the cascading command errors.

## What the tests establish

- Each test migrates an isolated temporary SQLite file with foreign keys and WAL enabled. Workers log in independently and pause after their first permission check. The tests accept either valid winner. Cleanup waits for worker exit, closes connections and retries temporary directory removal.
- Two recordings for 1,250 and 1 minor units must total 1,251 with the correct employees. Two void attempts must produce one winner, one ALREADY_VOIDED response and one correction. The original payment and the winning reason and employee remain readable.
- Competing category creations and renames test normalized uniqueness and stale edits. An archived category blocks new entries until reactivation and retains its prior expenses.
- A deferred foreign key violation at commit and a simulated permission withdrawal after an update exercise rollback. A second connection checks the saved rows and daily totals. The tests also disable an employee between authorization and posting.
- All ten operations deny unauthenticated, locked, cashier and Standard access. A packaged app ignores the Pro preview override. The tests use the development Pro policy for authorized calls and reject caller-supplied employee identities.
- Reopening the database under another login checks void history, archived categories, date boundaries and payment totals. Group counts and amounts must agree with the expected ledger and SQLite daily totals.

These checks exercise main-process services and SQLite. They do not launch the desktop interface or use a shop database.
