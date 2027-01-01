# Step 6.11.8 — Purchase return and supplier refund integration

Extract the update into the Aura POS 6.11.7 project root, beside package.json. Keep the existing project dependencies. Run the following from PowerShell.

```powershell
node scripts/verify-purchase-returns.cjs
```

The script checks the expected test files, runs the purchase return design contract and its tests, then runs the purchase verification chain. That chain includes earlier design checks, both standalone purchase races, migration history, type checks, the production build, TypeScript contracts and all tests/*.test.mjs suites. The script stops on the first failing command. The final success message is `PASS Step 6.11.8 purchase returns and supplier refunds integration and regression checks.`

To run only the ten new scenarios, use the following command.

```powershell
node --test tests/aura-purchase-return-integration.test.mjs
```

## Conditions and expected results

Each test creates and migrates a temporary SQLite database in WAL mode. Workers use separate connections and independent manager or administrator sessions. A shared start gate waits for the first permission check in each worker. The tests accept either winner. Cleanup closes database handles before removing the temporary directory.

| Scenario | What the test verifies |
| --- | --- |
| Duplicate full return with two receipts | One commit, two stock movements and two receipts, all attributed to the winning employee. |
| Duplicate fractional return | A second submission of the same 0.001 m quote fails even when the first slice rounds to zero money. |
| Two invoices sharing depleted stock | After damage removes 0.001 m, only one complete return can succeed. The other invoice retains its full payable. |
| Two collectors | One split settlement succeeds. The other sees a stale balance. Neither changes inventory. |
| Separate invoices | Parallel settlements leave 228 minor units owed and 228 pending. The supplier net is zero and both amounts remain individually visible. |
| Employee disabled while waiting | A manager whose account becomes inactive before the write lock cannot post the return. |
| Failure on the second receipt | An independent connection sees no partial change to stock, return history or financial rows. A clean retry succeeds. |
| Failure at commit | A deferred foreign key violation preserves the previous receipt and the outstanding refund. |
| Access restrictions | A Pro cashier, Standard administrator and locked session cannot use any of the seven service operations. |
| Archive and reopen | A fresh manager login sees original invoice labels and costs, the unchanged opening stock and all five history events across three pages. |

The fixture purchases two rings and 1.250 m of ribbon. The discounted invoice is 528 minor units, of which 300 are paid. Returning it in full clears 228 of debt and makes 300 refundable.

## Scope

Tests use service calls and SQLite. They do not drive Electron windows or contact payment providers. Duplicate prevention covers resubmission of the same reviewed quote and stale settlement amount. A newly reviewed request is a distinct operation. Check history before retrying after an uncertain response. No schema change is included.
