# Aura POS 6.5.8 | Inventory verification

Apply this incremental update over 6.5.7. Run from the project root with Node 24
and the project dependencies installed. The integration tests create temporary
SQLite databases with WAL enabled and remove them after the run.

Run the inventory integration tests alone.

    node --test tests/aura-inventory-integration.test.mjs

Run the ledger design tests, inventory contract check, schema verification,
production build, type checks and all project regression tests.

    node scripts/verify-inventory.cjs

The runner reuses verify-catalog.cjs, which discovers all tests in tests/.
Its catalog completion message precedes the final 6.5.8 success message.
The design tests run separately. Do not add the focused integration count
to the full regression count.

## Integration coverage

- Two workers sign in as different employees and wait at a shared gate before
  competing to open, receive, damage or reconcile the same variant.
- A separate connection verifies that a failed insert rolls back the ledger
  and releases the write lock. Integrity checks compare movement totals with
  the balance view and check SQLite integrity and foreign keys.
- One test revokes a manager role after authorization. Two tests simulate
  disabled edition features under the write lock in Standard and Pro.
- SQL fixtures link sale and purchase lines to movements. The tests compare
  those records after corrections, archival and reopening the database.
  They also check cursor pagination while new movements are posted.

These checks cover the main-process service and SQLite repository. They do
not exercise renderer or IPC behavior.

## Boundaries

As of 6.5.6, createInventoryRepository(db) in src/main/database/inventoryRepository.ts supports balance reads, history, direct opening, manual receiving, damage deductions and physical counts.
Use synchronous node:sqlite on the supplied connection. Keep src/shared/inventory.ts
as the asynchronous bridge contract. The service owns permission checks, session
identity and error translation. IPC will verify sender and request shape.
Never expose a raw movement insert, SQL fragment or transaction handle.

Use migration 005 and the inventory_balances view on schema 15. Keep one
append-only ledger per variant. No stored running totals, changes to shipped
migrations or separate opening balance column. Keep catalog creation and its
opening entries in the existing product transaction. Invoices and returns own
their signed movements and line linkage in one transaction.

## Inventory service (6.5.7)

Create the main-process service with createInventoryService(db, permissions).
Use the same connection and live PermissionService as the authenticated session.
Only the six InventoryBridge methods are available. The internal getBalance
helper stays private. No renderer or IPC registration is added by this step.

| Methods | Permissions |
| --- | --- |
| getHistory | inventory.view |
| listBalances | inventory.view and inventory.lowStock |
| recordOpening, receiveStock, recordDamage, reconcileCount | inventory.view, inventory.lowStock and inventory.adjust |

These permissions check the edition and role for each call. Balances expose
thresholds, including in write responses. The service rejects extra arguments
and proxies. Repository validation checks allowed fields, quantities, reasons,
and count tokens. No request may supply an employee ID. The service checks
the same session object before returning reads and inside each write lock.
For STALE_STOCK refresh the balance and recount before submitting again.

Run the service tests with Node 24 from the project root.

    node --test tests/aura-inventory-service.test.mjs

## Reads

- listBalances(filter?) returns Page<StockBalance>. Join inventory_balances to
  product_variants, products and units. Map only the shared fields. Include
  zero balances and archived records by default. Effective active is the
  conjunction of product, variant and unit flags. Use a left join for optional
  categories. A missing assigned category is a data error.
- Fetch latestMovementId in the same statement as quantityScaled, using
  (SELECT max(m.id) FROM stock_movements m WHERE m.variant_id=v.id).
  An untouched variant has null and zero. A depleted variant retains its ID.
  Use this same projection for the internal single-variant read during writes.
- Apply filters before pagination. Omitted category means any, null means
  uncategorized. Use bound instr searches on Arabic and English product and
  variant names, SKU and barcode. Fold ASCII English and SKU, preserve barcode
  zeros and case. Treat % and _ literally. Trim search, cap at 150 characters.
  Order by coalesce(p.name_ar,p.name_en) COLLATE NOCASE, p.id, v.id.
  Offset starts at zero. Refresh pages after catalog edits.
- out means zero, low means positive through the threshold, normal means above
  threshold. isLowStock includes zero as defined by the view. Never total
  unlike units. The balance has no cost or valuation fields.
- getHistory({variantId,movementType?,beforeId?,limit?}) returns Page<StockMovement>.
  Check existence in the same read snapshot. Missing ID gives NOT_FOUND, an
  existing variant without movements gives an empty page. Include all seven
  persisted types. Filter by variant, optional exact type and id < beforeId.
  Order by id descending using idx_stock_variant_history. Pass the last returned
  ID as the next cursor. Newer posts appear on refresh. Keep archived history
  readable. Historical names and prices belong to invoice snapshots.
- Both pages default to 25, accept 1–100 and fetch limit + 1 to compute more.
  Validate safe integer IDs, positive cursors, nonnegative offsets and enum
  members. Reject unexpected keys, accessors and invalid prototypes. Bind values.

## Commands and ledger effects

| Method | Input | Persisted entry | Guard |
| --- | --- | --- | --- |
| recordOpening | Positive quantity, required reason in notes | opening, +quantity | No prior movement, otherwise OPENING_NOT_FIRST |
| receiveStock | Positive quantity and reason | adjustment, +quantity | Manual receipt only |
| recordDamage | Positive magnitude and reason | damage, −quantity | Quantity at most current stock, otherwise INSUFFICIENT_STOCK |
| reconcileCount | Absolute count, expectedLatestMovementId and reason | adjustment, count − current | Check movement token first, then reject zero difference |

A zero opening during product creation skips the entry. A direct zero opening
request returns INVALID_QUANTITY. A count of zero is valid. Require a trimmed
visible reason for every direct opening, damage or adjustment (REASON_REQUIRED), cap notes and
reasons at 500 code points and reject control characters. Receipts and counts
share adjustment in the schema. Prefix notes with a main-generated receipt or
count label for human review. This label cannot serve as a reliable reporting
field. A future migration would be needed for a distinct structured subtype.
Manual receipts create no supplier debt, purchase invoice or cost change.

## Fractional quantities and count conflicts

Use parseUnitQuantity and formatUnitQuantity from src/shared/unitQuantity.ts.
Read decimalPlaces from the persisted immutable unit. Parse once at the form
boundary, then pass scaled integers only. A scaled value of 1250 at precision
3 means 1.250 m. Reject fractional pieces and excess precision without rounding.
Validate safe integer magnitudes and resulting balances. Reject unsafe additions
before writing using quantity > Number.MAX_SAFE_INTEGER - current. Fail closed
on unreadable balances. A scaled integer alone cannot reveal a mistaken input
unit, so refresh the selected variant when changing units in a form.

Example for cord at precision 3 with threshold 500

| Event | Signed scaled delta | Balance in metres |
| --- | ---: | ---: |
| Opening | +1250 | 1.250 |
| Receipt | +250 | 1.500 |
| Damaged length | −1000 | 0.500 |
| Physical count of 0.480 m | −20 | 0.480 |

Pass the observed absolute quantity as countedQuantityScaled, including zero.
For example, counting 480 scaled units against 500 records one adjustment of −20.
The repository stores the employee ID and prefixes the reason with "Count: ".
Capture latestMovementId as expectedLatestMovementId when counting begins. Under the write lock compare
the supplied token strictly, including null. Missing token is INVALID_INPUT.
A mismatch gives STALE_STOCK even if stock returned to its earlier total.
Refresh and recount. A matching token with equal quantity gives NO_CHANGE.
Neither case writes a row. Discard pending forms after database replacement.

## Transaction and authorization policy

1. Resolve inventory.view for management reads and inventory.lowStock for
   threshold-bearing balances. Writes require inventory.adjust plus access to
   the returned balance. Both editions allow admin and manager under existing
   feature flags. Cashiers use catalog checkout availability only.
2. Capture the live session in main. Reject actor IDs, movement types and
   signed deltas from callers. Validate payloads before acquiring a lock.
   Recheck the same session before releasing read data.
3. If db.isTransaction is true return BUSY without touching caller work.
   Acquire BEGIN IMMEDIATE. Recheck the same session, actor, permissions and
   edition under lock. On denial before mutation preserve any session audit
   event according to the catalog pattern, then return FORBIDDEN.
4. Load current balance and token, validate active actor and dependencies.
   Reject manual changes to archived products, variants, inactive units or
   inactive assigned categories with INACTIVE. Apply the command guards.
5. Insert exactly one bound row with server-derived user ID and sign. Let
   SQLite assign the ID and time. Read the inserted movement and fresh balance
   inside this transaction. Verify ID and expected total. Commit before
   returning StockChange. Never update, delete or replace a ledger entry.
6. On failure roll back only the owned transaction if still open. Map SQLite
   busy/locked to BUSY, unexpected errors to FAILED. Avoid leaking SQL details.
   If rollback fails, quarantine the connection. Do not automatically replay
   a receipt or damage after uncertain commit. Inspect history first. Schema
   15 lacks a durable request key for exactly-once retries.
