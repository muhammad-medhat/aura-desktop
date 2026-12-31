# Step 6.9.7 — Supplier management service

Extract over 6.9.6 at the project root. Schema 19 is unchanged.

## Main process

Create the service with the SQLite connection and live permission service
for the same store. Recreate it if the connection is replaced. The service
is synchronous. SupplierBridge describes a future asynchronous boundary.
This step registers no IPC handlers and adds no renderer screens.

```ts
import { createSupplierService } from './services/supplierService'

const suppliers = createSupplierService(db, permissions)
const result = suppliers.saveSupplier({
  mode: 'create',
  values: { name: 'النور', phone: '٠١٠ ١٢٣٤ ٥٦٧٨', address: null, notes: null }
})
if (result.ok) {
  const expected = result.data
  const updated = suppliers.saveSupplier({
    mode: 'edit', expected,
    values: { name: expected.name, phone: expected.phone, address: 'Alexandria', notes: null }
  })
  // Use updated.data as the new snapshot on success.
}
```

## Permissions

All calls require suppliers.manage and a current Pro admin or manager.
The existing edition policy enables Pro for development preview only.
Packaged builds use Standard and deny all supplier operations.

| Methods | Additional permissions |
| --- | --- |
| saveSupplier, getSupplier, listSuppliers | None |
| setSupplierActive, getSupplierBalance | suppliers.balances |
| getSupplierPurchases | suppliers.balances and purchases.manage |
| lookupSuppliers | purchases.manage |

The service checks permissions before input validation, binds the current
employee and session to one call, and requires the same identity throughout
repository checks. The repository validates exact input fields, normalizes
phones and rechecks authorization under the write lock before committing.
A changed session causes rollback or suppresses a read result.

Use setSupplierActive({ expected, active }) with a fresh full supplier.
Review STALE_RECORD before retrying. Settle each open purchase and refund
on UNSETTLED_INVOICES. Account totals are in integer minor units. Pass
{ supplierId, beforeId, limit } for history, omitting beforeId initially.
Use the last displayed ID as the exclusive cursor when more is true.

For the purchase picker use lookupSuppliers({ search }) exclusively.
The response contains active matches with id, name and phoneLast4.
Always recheck the selected supplier inside the future posting transaction.
Keep authorization, employee identity, balances and edition flags in main.

## Verify from the project root

```powershell
node --test tests/aura-supplier-service.test.mjs
npm run build
```
