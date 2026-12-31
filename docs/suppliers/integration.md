# Step 6.9.8 — Supplier integration and regression checks

Extract the four files over 6.9.7 in the directory containing package.json.
Use Node 24 with project dependencies installed. Schema 19 is unchanged.
This patch adds tests, a worker, a verification command and this guide.

## Run from PowerShell

For just the ten new scenarios, run

```powershell
node --test tests/aura-supplier-integration.test.mjs
```

For release verification, run

```powershell
node scripts/verify-suppliers.cjs
```

The full command checks that the seven supplier suites and worker are present,
checks the supplier design contract and scenarios, then runs the existing
verification chain through returns, sales, customers, inventory and catalog.
That chain checks migrations, builds the app, checks contracts and discovers
all tests ending in .test.mjs under tests, including the new scenarios.
The production build regenerates the usual build output. The final success
line is `PASS Step 6.9.8 supplier integration and regression checks.`
A failure exits with a nonzero code. Inspect the first failing assertion or
build error before rerunning the command.

## What the ten tests cover

| Scenario | Expected result |
| --- | --- |
| Local phone race | One normalized owner, still reserved after archival |
| Same name without phones | Both suppliers persist with separate IDs |
| Competing edits | One complete update, one stale snapshot |
| International phone race | One owner and no partial change to the other profile |
| Role revoked after authorization | No update |
| Errors after writes | Registration, edits, archival and reactivation roll back |
| Purchase before deactivation | A new debt prevents archival |
| Failure at commit | No leaked lock or partial edit, clean retry succeeds |
| Debt, returns and settlement | Separate open invoices, stable pagination and original snapshots after reopening |
| Authorization and privacy | Edition, role and session checks, active-only results with ID, name and phone suffix |

The tests create temporary SQLite stores with WAL and foreign keys enabled.
Each competing worker opens a separate connection and signs in through the
application's authentication service. Workers wait at a shared gate after
authorization so the assertions hold regardless of which employee wins.
The tests use generated credentials and remove their temporary stores.

Purchase fixtures use SQL against the migrated tables, constraints, movement
ledger and payment triggers. These tests exercise the supplier service.
Purchase posting through a future service, packaged Pro licensing, IPC and
renderer interaction are outside this test scope.
