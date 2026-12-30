# Aura POS 6.6.4 | Customer profile updates

Apply over 6.6.3. Schema 16 is unchanged. The main-process repository supports
registration, editing, listing, details and limited checkout lookup. Status
changes and financial methods remain design contracts. No IPC or UI changes.

## Editing a customer

Call getCustomer(id) when opening the edit form. Retain the complete original
response data as expected and edit a separate copy of the four profile fields.
Pass a trusted write context from the main process. Its actorId identifies the
employee and reauthorize must check the same live session and customers.manage.

```ts
const loaded = repo.getCustomer(id)
if (!loaded.ok) return loaded
const expected = loaded.data
const { name, phone, address, notes } = expected
return repo.saveCustomer({
  mode: 'edit',
  expected,
  values: { name, phone, address: newAddress, notes }
}, context)
```

The repository validates the input, acquires BEGIN IMMEDIATE, rechecks the
actor, compares the original snapshot and verifies the stored row before
commit. Only name, phone, address and notes are updated. Pass null to clear
an optional field. The current customer can retain their own normalized phone.
Another owner, including an archived customer, produces DUPLICATE_PHONE.

On STALE_RECORD reload the profile, show the competing changes and let the
operator review the edit. Never automatically resubmit an old draft against a
new snapshot. Schema 16 has no monotonic revision, so a change followed by an
exact reversal cannot be distinguished from no change. INACTIVE blocks edits
to archived customers. BUSY leaves caller transactions intact. Historical
sales retain customer_name and customer_id even after a profile edit.

## Main-process usage

Create the read service with createCustomerReadService(db, permissions) from
src/main/services/customerReadService.ts. Use the application's live permission
service on the same database. Use this boundary for all caller-facing reads.
The repository accepts trusted main-process calls and does not authenticate
callers itself. Registration and editing require the trusted write context from 6.6.2.

- listCustomers({ search: 'محمد', active: true, limit: 25, offset: 0 })
  requires customers.manage. Omit active for both active and inactive records.
- getCustomer(12) requires customers.manage and can retrieve an archived profile.
  Invalid IDs yield INVALID_INPUT and absent IDs yield NOT_FOUND.
- lookupCustomers({ search: 'Alex' }) requires customers.lookup and sales.create.
  Only active matches are returned. SQL selects id, name and phoneLast4 only.
  A missing phone gives null. Checkout never accepts an active override.
  Use a full phone number or digits within its visible four-digit suffix.
  Arbitrary fragments of the hidden phone portion are management-only.

The service rechecks permissions and the same authenticated session before
returning results. Checkout must still verify active status when posting a sale.

## Upgrade from schema 15

Before first launch, close Aura POS, retain a verified backup and check the
existing database with Node 24. Use the actual Electron userData directory.
For a typical Windows development installation run in PowerShell from the project root

    node scripts/check-customer-phones.mjs "$env:APPDATA\aura-pos\database\aura-pos.db"

Skip the check for a fresh installation without a database. The CLI opens an
existing file read-only. Exit 0 means no phone conflicts. Exit 1 reports
invalidIds and duplicateIds (groups of customer IDs sharing a canonical number).
Exit 2 means the check could not run. Verify the path and schema. The command
does not print names or numbers. Review flagged records against the source data
and correct them on the old version before retrying. Do not delete customer IDs
or change invoice links. No automated merge or correction tool is included.

On startup the existing upgrade system applies migration 016. It validates
all non-null phone values including inactive customers in a staging table.
Any invalid or duplicate number aborts the upgrade and leaves the prior schema
and data intact. Startup cannot finish until conflicts are resolved. A clean
upgrade replaces formatted numbers with canonical text and blanks with NULL.
The original display formatting is retained only in the previous backup.
The migration runs through the same SQL path during restore. No manual SQL
or separate migration command is required.

## Data ownership

Migration 006 already owns customers, sales, sale_items, payments, sale_balances
and customer_balances. Schema 15 stores one display name in any language.
Keep that original spelling. Do not invent translations or automatically
register walk-in buyers. A walk-in sale has both customer fields null.

| Operation | Intended result |
| --- | --- |
| saveCustomer create | Return a new active row with SQLite ID and timestamp |
| saveCustomer edit | Compare the complete expected row before changing profile fields |
| listCustomers | Management list with optional active filter, including archived by default |
| lookupCustomers | Active checkout matches with ID, name and last four phone digits only |
| getCustomer | Management profile, including inactive customers |
| setCustomerActive | Archive or reactivate the same ID using the expected row |
| getCustomerBalance | Amount owed, pending refunds and signed net in minor units |
| getCustomerInvoices | Paged invoices with the original customer name and current settlement figures |

Use positive safe integer IDs. Return NOT_FOUND for an unknown customer,
an empty page for a known customer with no invoices and zero for each balance
field in that case. Do not expose deletion, manual balance changes or a generic
SQL interface. New public requests must be plain records with exact fields.
Reject nested accessors, unknown keys, forged actor or edition, and extra arguments.

## Registration and duplicate rules

- Require a visible trimmed name, 1–150 Unicode code points. Allow Arabic,
  English and mixed names. Optional address and notes are limited to 300 and
  1000 code points respectively. Convert blank optional fields to null.
  Reject unsafe controls, bidi overrides and malformed Unicode.
- Phone is optional. Follow phoneKey in reference.mjs. Limit raw input to 40
  characters. Accept ASCII, Arabic-Indic and Persian digits, single separators
  (space or hyphen) between digit groups, and one leading + or 00. Keep 7–15
  digits after the international prefix. Reject all-zero numbers, letters,
  extensions and malformed separators with INVALID_PHONE. This is a format
  check only. Keep local leading zeros. Do not guess a country, so a local
  number and its international form may remain distinct.
- Store the canonical phone in customers.phone. Match it across active and
  archived customers, excluding only the row being edited. Reject conflicts
  with DUPLICATE_PHONE. Suggest reactivation for archived owners. Permit shared
  names and multiple null phones. A name match alone cannot establish identity.
- Migration 016 adds a partial unique index across active and inactive records.
  Insert and update triggers reject noncanonical stored values. Application
  writes normalize before binding and return DUPLICATE_PHONE on conflict.
  The original migration 006 remains unchanged.

## Search and pagination

The runtime nameKey in customerReads.ts normalizes both operands. It normalizes NFC, removes
tatweel and common Arabic vowel marks, folds case and collapses whitespace.
Keep distinct Arabic letters distinct. Register the helper per connection.
Use bound instr(aura_customer_name(name), ?) for literal substrings including % and _.
For phone-like searches normalize digit sets and separators, allowing partial
digits without applying the registration minimum. Never match an empty phone
fragment. Cap search at 150 code points. Reject blank checkout searches.
Management can omit search. Use a stable ORDER BY aura_customer_name(name), id before
LIMIT and OFFSET. Default to 25 rows, max 100, nonnegative safe offset.
Fetch one extra row for more. Substring searches and normalized sorting can
scan the table. Offset pages can shift when records change between requests.
Phone input accepts Arabic-Indic, Persian and ASCII digits, internal spaces
or hyphens and an international + or 00 prefix. No country is inferred.

## Transactions and status changes

1. The service resolves the authenticated employee, role and edition before
   data access. Capture the immutable session and supply the write context
   internally. Recheck that session after reads and inside BEGIN IMMEDIATE.
2. Reject caller-owned transactions with BUSY. Under the writer lock reload
   the row and compare all expected fields, including nulls and active status.
   Return STALE_RECORD for a mismatch. Schema 15 cannot detect edits that
   revert to the identical snapshot. Add a revision column later if required.
3. Reject editing an inactive row with INACTIVE. Repeated requests for the
   current status with a matching snapshot return the row unchanged.
   Block deactivation with UNSETTLED_INVOICES when any invoice has a nonzero
   balance, including pending refunds. Recheck phone uniqueness on reactivation.
   Allow historical reads, returns and settlement against existing invoices.
4. Bind all values, reread the saved row and commit before reporting success.
   Roll back only owned transactions on failure. Preserve session invalidation
   audit events on pre-mutation denial using the inventory service pattern.
   Map lock errors to BUSY and known phone uniqueness conflicts to DUPLICATE_PHONE.
   Return FAILED for unexpected errors without exposing SQL or customer data.
5. Checkout must independently recheck the active customer under its own write
   lock and copy the trusted name to sales.customer_name at posting time.

## Financial records

Use the summary, history and deactivate examples in reference.mjs. Derive all
amounts from sale_balances, which aggregates items and payments separately.
Never join raw payment rows to sale lines to calculate totals. Positive balances
are debt. Sum negative balances as positive refunds due. Compare net with
customer_balances.balance_minor. Reject unsafe integer results or SQL overflow.

For example, 100 owed on invoice A and 100 refundable on B produce zero net,
but both invoices remain unsettled. Never offset them automatically.
Use sales.customer_id for ownership and sales.customer_name for display.
Sort newest ID first with an exclusive beforeId cursor and limit + 1.
Scope every page to the same customer, even when a foreign cursor is supplied.
Return summaries only. Invoice detail and settlement belong to their own services.

## Permissions and editions

| Capability | Standard | Pro | Required permissions |
| --- | --- | --- | --- |
| Limited checkout search | All staff | All staff | customers.lookup and sales.create |
| Manage profiles and status | Admin, manager | Admin, manager | customers.manage |
| Read balances and invoice summaries | Admin, manager | Admin, manager | customers.manage and invoices.all |
| Post new unpaid sales | Disabled | Admin, manager | sales.create and sales.credit |

Both editions retain visibility of prior obligations for management. Standard
can accept split payments if the final new invoice balance is zero. Use the
existing requireCheckout with database-derived totals and a verified linked
customer for credit. Do not apply the new-sale check to returns. Reject locked,
signed-out, password-change-required or replaced sessions with FORBIDDEN.
Pro checks use the existing preview policy. This design adds no licensing logic.

## Verification and next steps

From the project root with Node 24 and installed dependencies run

    node --test docs/customers/customer-design.test.mjs
    npx --no-install tsc --noEmit --strict --skipLibCheck --target ES2022 --module ESNext --moduleResolution bundler --types node docs/customers/repository.contract.ts
    npm run typecheck

    node --test tests/aura-customer-repository.test.mjs tests/aura-customer-reads.test.mjs
    node scripts/verify-inventory.cjs

Tests use temporary SQLite databases. Next implement activation and
deactivation checks. Design reference examples remain independent of runtime code.
