# Step 6.11.7 — Purchase return service

Use createPurchaseReturnService in the main process with the application's database and existing permission service. Keep both dependencies in main. The patch adds a service and public permission names. It does not register new IPC handlers or connect a payment processor.

```ts
import { createPurchaseReturnService } from './services/purchaseReturnService.ts'

const returns = createPurchaseReturnService(db, permissions)
const draft = {
  purchaseId: 1,
  selection: {mode:'partial', lines:[{itemId:2,quantity:'٠٫٦٢٥'}]}
} as const
const reviewed = returns.quote(draft)
// Once the employee confirms this specific quote and reason
if (reviewed.ok) {
  const result = returns.post({
    ...draft, expected:reviewed.data, reason:'Wrong size', refunds:[]
  })
}
```

## Access

All seven methods require a live Pro administrator or manager with purchases.return, purchases.manage, suppliers.manage, suppliers.balances and products.cost. The existing edition policy controls access. A locked session, forced password change, inactive account or mismatched live role blocks the operation.

| Methods | Additional rules |
| --- | --- |
| search, lookup | Search candidate invoice numbers and resolve an exact purchase. External numbers require the supplier ID for exact lookup. |
| quote | Full or partial selection. Use one original item ID per line with either quantity as decimal text or quantityScaled as a positive integer. |
| post | Submit the reviewed quote and reason. An empty refunds array leaves money pending. Any receipt requires purchases.refund. |
| receive | Requires purchases.refund, the displayed expectedPendingMinor and a nonempty split. |
| history, detail | Financial reads require the same base access. An employee filter only narrows results. |

The two new grants use the existing Pro purchases feature and are assigned to both management roles. The service checks them independently. This step does not introduce per-user permission editing.

## Validation and identity

The service captures one authenticated login per call. The repository verifies the same login and account under the writer lock and before commit, or after closing a read snapshot. A new login with the same employee ID cannot continue the operation. Never submit an employee ID to set the author of a return or receipt.

Arabic and English decimal text is converted with the original item's precision within the transaction. Monetary values are integer minor units. No client-supplied price, balance or stock amount overrides stored data. A changed quote or pending balance requires a fresh review. Reconcile uncertain receipts against history before retrying.

Run the focused service and permission checks from the project root.

```powershell
node --test tests/aura-purchase-return-service.test.mjs tests/aura-permissions.test.mjs tests/aura-auth-bridge.test.mjs
npm run build
```
