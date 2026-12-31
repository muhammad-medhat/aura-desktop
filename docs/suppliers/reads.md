# Step 6.9.3 — Supplier reads

Extract the patch at the project root over 6.9.2. Keep the existing supplier
migration (schema 18). These calls run in the main process, outside an open
transaction. No IPC channels or screens are added.

```ts
const suppliers = createSupplierRepository(db, permissions)
const active = suppliers.listSuppliers({ search: 'النور', active: true, limit: 25, offset: 0 })
const archived = suppliers.listSuppliers({ active: false })
const profile = suppliers.getSupplier(12)
const choices = suppliers.lookupSuppliers({ search: '٥٦٧٨' })
```

Pro admins and managers need suppliers.manage and a current authorized account.
Management returns complete profiles, including contact fields and notes.
Omit active to include both states. A missing ID returns NOT_FOUND.
Read data only when result.ok is true. Pages expose data.items and data.more.
Increment offset by the number of items received when more is true.
Start over when filters change or suppliers are edited. Pages are ordered by
normalized name then ID. The default limit is 25 and the allowed range is 1–100.

Search accepts up to 100 Unicode characters. Names use literal substrings,
ignore English case, collapse spaces and ignore Arabic tatweel and common
vowel marks. Original spelling is preserved. Phone search accepts ASCII,
Arabic-Indic and Persian digits, spaces and hyphens. An international prefix
such as ٠٠٢٠ becomes +20. Management accepts phone fragments.

Purchase lookup also requires purchases.manage and a nonblank query. It
returns only active matches with id, name and phoneLast4 (null when absent).
Use a name, a complete number or up to four digits within the visible suffix.
A hidden prefix alone cannot match the phone. Always check the selected
supplier's active status again inside the future purchase write transaction.

## Verify from the project root

```powershell
node --test tests/aura-supplier-reads.test.mjs
npm run build
```
