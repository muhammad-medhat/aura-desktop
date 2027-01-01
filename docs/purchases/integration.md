# Step 6.10.8 — Purchase integration checks

Extract the four files into the Aura POS 6.10.7 project root beside package.json, preserving their folders. Use Node.js 24.24.0 and the existing project dependencies. Run the full check from that directory.

```powershell
node scripts/verify-purchases.cjs
```

The runner stops on failure. Look for the final line `PASS Step 6.10.8 purchase integration and regression checks.` The purchase design contract and tests run first, then both six-worker repository races, then the supplier verification chain. This includes earlier design checks, migration history, type checks, production build, contracts and all tests matching tests/*.test.mjs. The new suite runs once within that chain.

To repeat just the ten service integration tests, run the following command.

```powershell
node --test tests/aura-purchase-integration.test.mjs
```

## Checks and expected outcomes

The suite migrates temporary WAL databases with foreign keys enabled. Each competing worker opens its own connection, authenticates and waits after its first permission check. The test releases the workers together and accepts either winner. The tests check stored employee IDs against login identities.

| Scenario | Expected outcome |
| --- | --- |
| Concurrent invoices | Two sequential numbers. Two purchases add four pieces and 2.500 m to the existing 0.375 m. Each line links to one employee-attributed movement. |
| Supplier reference differing only in case | One invoice, one pair of payments and no gap in numbering. |
| Same outstanding balance | One split settlement succeeds. The second attempt reports STALE_RECORD. Inventory stays unchanged. |
| Separate invoices | Both settlements succeed. The supplier owes no refund and the shop still owes 100 minor units on one invoice. |
| Manager deactivated after authorization | Settlement is denied and ledger rows stay unchanged. |
| Failure during posting | A trigger fails the second line or card payment. An independent reader sees no partial changes. The retry receives PUR-000001. |
| Failed settlement | Overpayment is rejected. A deferred foreign key failure at commit leaves the initial split intact. A clean retry succeeds. |
| Invalid inputs | Fractional pieces, excess metre precision, a supplied employee ID and an outdated quote cannot create stock. |
| Reopen after edits | A manager reads the original supplier and variant names, negotiated price and settled total after archival and catalog changes. |
| Restricted access | A Pro cashier and a Standard administrator cannot read or settle the invoice. |

The invoice fixture uses minor currency units. Two pieces at 100 plus ١٫٢٥ metres at 302 give 578 after rounding. Discounts of 20 and 30 reduce this to 528. Cash of 100 and card of 200 leave 228. A transfer of 200 and a wallet payment of 28 settle it.

## Scope

These tests exercise the main-process services and SQLite. They do not initiate bank transactions or drive Electron windows. Duplicate protection uses a supplier invoice reference. With no reference, separate submissions can both succeed. Check history before retrying after an uncertain response. No migration or application code changes are needed.
