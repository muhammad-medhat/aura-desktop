# Step 6.9.4 — Supplier profile edits

Extract over 6.9.3 at the project root. Schema 18 remains unchanged.
Use the main-process repository with an authorized Pro admin or manager.
Keep the snapshot returned when the edit form opened separate from the draft.

```ts
const loaded = repo.getSupplier(id)
if (loaded.ok) {
  const expected = loaded.data
  const { name, phone, address, notes } = expected
  const draft = { name, phone, address, notes }
  // Apply form changes to draft only.
  draft.name = 'نور للتجارة'
  const saved = repo.saveSupplier({ mode: 'edit', expected, values: draft })
  // On success, use saved.data for the next edit.
}
```

Send all four fields. Names require 1–150 characters. Address and notes allow
300 and 1000 characters respectively. Blank optional fields become null.
Phone normalization follows registration. The same supplier may keep its
number. Archived owners retain their numbers. Clearing a phone releases it.

- STALE_RECORD means the stored profile changed. Reload and let the user reconcile edits.
- DUPLICATE_PHONE means another supplier owns that number.
- BUSY means a competing writer or an existing caller transaction prevented the operation.
- INACTIVE requires reactivation before editing. NOT_FOUND means the ID is missing.
- INVALID_INPUT and INVALID_PHONE require corrected input.
- FORBIDDEN requires an authorized session. FAILED indicates a storage or verification error.

BEGIN IMMEDIATE protects comparison, conflict checks, update, readback and
authorization through commit. Comparison covers all seven profile fields.
A change reversed to exactly the original values before saving is indistinguishable
from no change. This step uses no revision counter. Existing purchase names,
lines, stock entries and payments remain untouched. No renderer or IPC changes.

Run from the project root with Node 24 and installed dependencies.

```powershell
node --test tests/aura-supplier-updates.test.mjs
npm run build
```
