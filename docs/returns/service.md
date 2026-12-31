# Aura POS 6.8.7 | Returns and refunds service

Apply the seven files over 6.8.6 at the project root. No migration is required.
Use the service as the synchronous main-process entry point for future IPC.
The database, policy, authentication and permissions objects stay in main.

## Construction

From a main-process module in src/main, reuse the application's database and
permission service. Both must belong to the same store and live session.

```ts
import { createReturnsService } from './services/returnsService.ts'

const returns = createReturnsService(db, permissions)
const result = returns.getInvoice({ invoiceNo: 'INV-000001' })
if (result.ok) {
  const { saleId, revision } = result.data
  const preview = returns.quoteReturn({
    saleId,
    expected: revision,
    selection: { mode: 'full' }
  })
  // Present a successful quote for review before posting anything.
}
```

The frozen service can be reused after logout and login. Each call binds a
fresh employee session. Use getInvoice, quoteReturn, postReturn, postRefund
and listHistory with the requests in invoice-lookup.md, return-quotes.md,
post-return.md and history.md. The shared data types live in src/shared/returns.ts.

## Access rules

Standard and Pro use the same rules. The existing salesReturns feature gates
both sales.return and the new sales.refund permission. Both are currently
granted to administrators and managers. Cashiers have neither. The separate
permission allows the payout check to be tested and enforced independently.
There is no new role editor or second-employee approval flow.

| Operation | Required access |
| --- | --- |
| Read or quote | sales.return and invoice access |
| Return without payout | Same access and valid confirmed quote |
| Return with any payout | Same checks plus sales.refund |
| Settle a pending refund | sales.return, sales.refund and invoice access |
| History | sales.return and invoices.all with invoice access |

The permission service verifies the current login, active employee, role,
edition and mandatory password change status. The repository reads the
invoice owner from SQLite. Cross-employee access requires invoices.all.
Management may return goods sold by a different employee. The employee
filter for history cannot change who records an operation.

## Validation and transaction behavior

The service forwards the original argument list to the repository for one
consistent validation path. The repository accepts exact data objects and
copies business inputs before opening the write transaction. Never pass
employee identity, roles or authorization flags in a request. Unknown keys,
accessors, invalid quantities, malformed reasons, stale quotes and excessive
refunds fail without modifying inventory or money.

For payouts the repository checks the validated refund list before taking
the writer lock, again under the lock, and before commit. A changed session,
including a new login with the same employee ID, fails authorization.
The service never substitutes another user or retries a request automatically.
Use the returned revision to refresh the invoice after a successful write.

FORBIDDEN means the caller lacks an active authorized session. On BUSY or
STALE_INVOICE reload and review the invoice. Never replay an uncertain
external payout. Electronic refunds record confirmed payments only.
No returns IPC, renderer screens or bank integration are included.

## Verification

    node --test tests/aura-returns-service.test.mjs tests/aura-returns-repository.test.mjs tests/aura-permissions.test.mjs tests/aura-auth-bridge.test.mjs
    npm run build

The service tests create temporary SQLite stores with password-based logins.
They check the two editions, session and account changes, rejected identity
fields, permission withdrawal, rollback and attribution across employee changes.
