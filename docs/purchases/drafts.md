# Step 6.10.2 — Purchase drafts

Extract over 6.10.1 at the project root. The four new files add a main-process
repository, shared types, SQLite tests and this guide. Schema 19 is unchanged.

## Using the repository

Create the supplier service and purchase repository with the same database
and live permission service. Each purchase call checks purchases.manage,
suppliers.manage, suppliers.balances and products.cost. Pro administrators
and managers have these grants. The existing packaged policy uses Standard.

```ts
import { createPurchaseRepository } from './database/purchaseRepository.ts'
import { createSupplierService } from './services/supplierService.ts'
import type { PurchaseDraft } from '../shared/purchases'

const suppliers = createSupplierService(db, permissions)
const purchases = createPurchaseRepository(db, permissions)
const choices = suppliers.lookupSuppliers({ search: 'نور' })
// Let the operator choose a supplier from choices.data.items after checking choices.ok.
function startDraft(selectedSupplierId: number) {
  const draft: PurchaseDraft = {
    supplierId: selectedSupplierId, supplierInvoiceNo: null, discountMinor: 0, lines: []
  }
  const added = purchases.addPurchaseItem({
    draft, source: { mode: 'barcode', barcode: '0012' }, quantity: '٢'
  })
  if (!added.ok) return added
  return purchases.validateDraft(added.data)
}
```

- Use resolveVariant with exactly one selector. SKU follows SQLite NOCASE,
  barcode matches exact text including leading zeros, and variantId is a
  positive safe integer. Product IDs are never substituted for variant IDs.
- Simple products use the unnamed variant. Variable products require a
  specific variant. Product, variant, unit and any category must be active.
  Zero stock is allowed. Display names prefer Arabic with English fallback.
- addPurchaseItem accepts an initially empty draft and returns a new draft.
  It uses the suggested catalog cost and a zero line discount. The caller can
  change the negotiated cost. Keep the returned draft for subsequent edits.
- validateDraft requires 1–100 distinct variant IDs. It rechecks the active
  supplier and all lines in one read transaction, preserving line order.
  The result includes quantityScaled, decimalPlaces and resolved display
  fields. Keep this result separate from the editable draft.
- A repeated scan returns DUPLICATE_VARIANT. Edit the existing quantity.
  For 1.250 meters enter "1.250" or "١٫٢٥٠" with a three-decimal unit.
  Both produce 1250 scaled units. Pieces reject fractions. Do not use floats.
- Pass null when no supplier invoice reference is available. Otherwise use
  trimmed nonblank text up to 100 Unicode code points. DUPLICATE_INVOICE
  applies to that supplier only. Draft checks reserve neither a number nor stock.
- Amounts are nonnegative safe integers in minor units. This step checks their
  input shape. Computing totals and checking discounts against the calculated
  gross amount belong to Step 6.10.3.
- No renderer, IPC, invoice, stock or payment writes are included. Future
  posting must revalidate inside its own write transaction. Public draft
  calls return BUSY when invoked inside a caller-owned transaction.

## Local checks

```powershell
node --test tests/aura-purchase-draft.test.mjs
npm run build
```
