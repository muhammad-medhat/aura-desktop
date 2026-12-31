# Step 6.9.5 — Supplier activation and deactivation

Close Aura POS and back up the store before installing. Extract over 6.9.4 at
the project root. Run the checks below, then start the updated app. Its normal
migration runner installs schema 19. The migration adds triggers and leaves
existing records untouched. Older builds may reject the upgraded database.

## Repository contract

Use the main process with a current Pro administrator or manager who has
suppliers.manage. Pass the full profile originally loaded for this decision.

```ts
const loaded = repo.getSupplier(id)
if (loaded.ok) {
  const archived = repo.setSupplierActive({ expected: loaded.data, active: false })
  // Use archived.data as the new snapshot on success.
}
```

Pass active true with the latest archived snapshot to reactivate. A repeated
request with a current snapshot succeeds without a second update. Refresh on
STALE_RECORD and let the operator review the new state. A competing writer or
caller transaction returns BUSY. Do not retry a stale decision automatically.

## Financial and purchase rules

- UNSETTLED_INVOICES means at least one invoice has a positive amount payable
  or a negative amount awaiting refund. Settle each invoice separately.
- An inactive supplier keeps its ID, phone reservation and all purchase history.
  Valid archived accounts can be reactivated even if legacy invoices need
  settlement. Reactivation does not settle any balance.
- The purchase picker hides inactive accounts. When posting, re-read the active
  supplier under the same write lock and copy its current name into the invoice.
  SQL rejects missing or inactive suppliers and mismatched names.
- Original purchase lines require an active supplier. Historical returns and
  payment or refund entries remain possible. A later return may create a new
  refund due on an archived account. Keep stock movements and invoice lines
  in one transaction so a rejected line also rolls back its movement.
- This is a repository and database change. No renderer or IPC changes.

## Local checks

```powershell
node --test tests/aura-supplier-status.test.mjs
npm run build
```
