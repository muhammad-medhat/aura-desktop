# Aura POS 6.9.1 | Suppliers repository design

Extract at the project root over 6.8.8. Run with Node 24 and installed
dependencies from the folder containing package.json.

    node docs/suppliers/verify.cjs

The runner checks repository.contract.ts and runs supplier-design.test.mjs.
The reference model is deliberately limited to disposable test databases.
It exercises proposed constraints, search semantics and existing purchase
views. It is not a production service, migration or IPC endpoint. Schema
17 and all current store data remain unchanged.

## Scope and permissions

Migration 007 already stores suppliers, purchases, purchase items, supplier
payments and two balance views. Keep those records in both editions. Follow
editionPolicy.ts and permissionService.ts. Standard currently disables
suppliers, purchases and supplierBalances. Pro admins and managers can use
the operations below. Cashiers cannot. Never delete, hide by rewriting, or
convert supplier records when the licensed edition changes.

| Main-process operation | Required permissions | Contract |
| --- | --- | --- |
| saveSupplier | suppliers.manage | Create an active supplier or compare and edit a profile |
| getSupplier, listSuppliers | suppliers.manage | Retrieve one profile or a bounded page |
| lookupSuppliers | suppliers.manage and purchases.manage | Active purchase picker with ID, name and last four phone digits |
| setSupplierActive | suppliers.manage and suppliers.balances | Validate status and unsettled invoices in one transaction |
| getSupplierBalance | suppliers.manage and suppliers.balances | Amount owed, refund due and signed net |
| getSupplierPurchases | All three | Newest purchases first, including archived supplier history |

Authenticate before lookup. Require a current session without mandatory
password change. Check the same employee, role and edition again under the
write lock and before commit or release of a read result. Never accept
employee IDs, balances, permission flags or SQL fragments as profile input.
Return FORBIDDEN before exposing whether a supplier exists. Map unexpected
database errors to FAILED. Keep phone numbers and notes out of diagnostics.

## Registration and editing

Use a main-process supplier repository and a service following the existing
customer pattern. Accept exact plain records. Reject accessors, proxies,
unexpected keys, controls, invisible-only names and unsafe IDs. Trim text.
Use name 1–150, optional address up to 300 and optional notes up to 1000
Unicode code points. Empty optional fields become null. Default new records
to active. Only the status operation changes is_active.

Names can repeat. One non-null canonical phone belongs to one supplier,
including inactive records. Customer phones are independent. On a match
offer the existing record, including reactivation when appropriate. Never
merge records automatically. With no phone, a similar name is a review hint,
not a reliable identity key.

Normalize with the existing customer rules. Extract the pure utility into a
shared main-process module during implementation and preserve existing imports.

| Entered | Stored |
| --- | --- |
| ٠١٠ ۱۲۳۴-5678 | 01012345678 |
| 0020 1012345678 | +201012345678 |
| +20 1012345678 | +201012345678 |
| Blank or null | NULL |

Accept ASCII, Arabic-Indic and Persian digits, one optional leading plus
and single separators of space or hyphen between groups. Maximum raw length
40. After conversion require 7–15 digits. International values begin with
a nonzero digit after the plus. Preserve local zeros. Without a country
setting a local number and an international number remain distinct.

## Upgrade and transaction plan

Schema 17 has a nonunique supplier phone index. Before enabling production
writes, add a new self-contained SQL migration following migration 016.
Do not edit historical migrations. Apply migrations independently of edition
so startup and restore stay compatible.

1. Inspect every legacy phone including inactive records. Stage canonical
   values and find invalid values, embedded NULs and duplicates before
   updating. Abort the entire upgrade on conflict. Report affected IDs only.
2. Store canonical values, then create a partial unique index on non-null
   phones and reject noncanonical inserts and updates at database level.
   Preserve IDs, timestamps, invoice links and null phones. The fixture's
   JavaScript upgrade models outcomes only. Production SQL must replay
   without JavaScript callbacks, including backup restore.
3. Add database guards against new purchases for inactive suppliers and
   against archiving with any nonzero invoice. Preserve existing unsettled
   history on legacy inactive accounts. Permit settlement and reactivation.
4. Update schema version checks, migration fixtures, protected startup
   and backup verification together. Test rollback and concurrent phone
   claims on two connections before release.

Each write owns BEGIN IMMEDIATE. Return BUSY for a caller transaction or
a competing lock. Re-read the expected profile including nullable fields
and status, compare using null-safe equality, and reject STALE_RECORD.
Exclude the current ID from edit conflict checks. Map only phone uniqueness
violations to DUPLICATE_PHONE. Validate the persisted result, reauthorize
and commit. Roll back on every failure. Never use INSERT OR REPLACE.
A snapshot cannot detect a change reversed before comparison. Add a
monotonic revision in a later migration if that distinction becomes necessary.

## Bilingual search and pagination

Normalize names for matching only with NFC, lowercase, trimmed and collapsed
whitespace, removal of tatweel and Arabic marks U+064B–U+0652. Preserve
original spelling. Do not merge distinct Arabic letters. Normalize numeric
fragments separately without the full registration length requirement.
Use bound parameters and literal substring matching with instr. Use a
deterministic connection-local function like customerReads.ts for Unicode
name matching. Keep filtering and pagination in SQL in production.

List supports optional search, active true or false, and all states by
default. The purchase picker requires nonblank search and active rows only.
Bound queries to 100 characters. Default limit 25, range 1–100, offset a
nonnegative safe integer. Sort by normalized name then ID, fetch limit+1
and return items and more. A missing supplier returns NOT_FOUND. A valid
supplier with no purchases has zero balances and empty history.

## Activation and historical integrity

Never hard-delete suppliers. Deactivation checks for any purchase_balances
row with balance_minor different from zero while holding the writer lock.
Return UNSETTLED_INVOICES on any debt or pending refund. Reactivation checks
the latest expected profile, valid fields and phone ownership again. New
purchase posting must reload an active supplier under the same lock and
copy its name into purchases.supplier_name. Profile edits and status changes
never alter prior purchase snapshots. A supplier invoice number is unique
within its supplier. Internal invoice numbers are unique store-wide.

## Financial reads

Use a single read snapshot. Aggregate purchase_items and supplier_payments
separately by purchase_id before joining. Never multiply line totals by
the number of payments. Use integer minor units with safe-range checks.

    purchased = sum(original line total_minor after discounts)
    returned  = sum(return line total_minor)
    net       = purchased - returned
    paid      = sum(payment) - sum(refund)
    balance   = net - paid
    owed      = sum(max(invoice balance, 0))
    refundDue = sum(max(-invoice balance, 0))
    account   = owed - refundDue

Reconcile each invoice against purchase_balances and the signed account
against supplier_balances. Reject missing rows, negative net or paid,
unsafe arithmetic and inconsistent totals. Do not store a mutable balance.
For example, 450 owed on one invoice and 450 due back on another give zero
net. Both remain open until settled independently.

Read purchase history by exact supplier ID with optional positive beforeId,
ordered by purchase ID descending. Bind id < beforeId, fetch limit+1 and
use the last displayed ID for the next page. Include both invoice numbers,
the supplier name recorded on the purchase, timestamp and the financial
components in the contract. Return no unrelated supplier data.

## Implementation order

Begin with registration, normalization, legacy validation and uniqueness.
Continue with reads, profile updates, activation, financial history, the
service boundary and integration tests. The design checks use simulated
sessions. They do not replace integration tests for production writes.
