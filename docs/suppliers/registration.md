# Aura POS 6.9.2 | Supplier registration

Apply over Step 6.9.1. Close Aura POS and keep a verified backup before
opening the updated application. Extract at the project root, preserving
the directories. No package installation or manual SQL is required.

## Check an existing store before launch

The normal database path is database/aura-pos.db under Electron userData.
For the default Windows location use PowerShell from the project root.

    $db = Join-Path $env:APPDATA 'aura-pos\database\aura-pos.db'
    if (Test-Path -LiteralPath $db) {
      node scripts/check-supplier-phones.mjs "$db"
    }

If using a different userData directory, supply the actual database path.
A new store with no database needs no preflight. The checker opens an
existing database read-only and prints ID lists. No contact data is printed.

- invalidIds lists suppliers with malformed phones.
- duplicateIds groups suppliers that normalize to the same nonempty number.
- invalidProfileIds lists invalid names, addresses or notes under the new
  input rules. These are advisory for migration. No profile text is rewritten.

Exit 0 means clean, 1 indicates findings and 2 means the check could not run.
Review flagged records with the store owner in the previous environment.
Correct phone conflicts before upgrading. Never delete a supplier or merge
purchase histories to resolve a conflict. An unknown phone can be null.
Repeat the check after correction.

## Upgrade behavior

Migration 018 runs automatically in both editions at startup. It validates
all active and inactive suppliers in a staging table before updating phone
values, and installs canonical-format triggers and a partial unique index.
The migration runner rolls back on any bad phone or collision. A failed
upgrade from 17 stays at 17. Do not change PRAGMA user_version manually.
Supplier IDs, status, names, notes and historical purchases remain intact.
The CLI, restore checks and app use the same migration registry. The original
17 history hashes have been preserved. Schema 18 requires an updated app.

## Main-process API

Use the live permission service and database from the same store.

```ts
const suppliers = createSupplierRepository(db, permissions)
const result = suppliers.saveSupplier({
  mode: 'create',
  values: {name: 'شركة النور', phone: '٠١٠ ۱۲۳۴-5678', address: null, notes: null}
})
```

The stored phone in this example is 01012345678. Normalize ASCII, Arabic
and Persian digits. Spaces and single hyphens are accepted between digit
groups. Convert the international prefix 00 to +. No country is inferred.
Local numbers and international numbers remain distinct. Blank or null
phones can repeat. A present number is unique across all suppliers, including
inactive ones. A customer can independently use the same number.

Only authenticated Pro administrators and managers may register. The
repository checks the role and session again under BEGIN IMMEDIATE and
before commit. The application supplies no ID or status. Successful registration
returns the active supplier. Invalid input, invalid phone, duplicate phone,
permission failure and lock contention have separate public errors. The
repository never commits or rolls back a transaction owned by its caller.

This step adds no supplier UI, IPC, edit or activation operation. The
6.9.1 prototype remains a schema 17 design fixture and must never be used
as a production upgrade.

## Verification

    node docs/suppliers/verify.cjs
    node --test tests/aura-supplier-repository.test.mjs
    npm run build

Tests create disposable stores. No test requires the business database.
