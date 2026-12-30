# Aura POS 6.6.8 | Customer integration checks

Apply over 6.6.7. This package updates tests, verification tooling and documentation
only. It leaves the application and schema 17 unchanged.

## Verification

From the project root with Node 24 and project dependencies installed, run

    node scripts/verify-customers.cjs

The runner checks the customer design and TypeScript contract, then calls
verify-inventory.cjs for its ledger design checks, migration history, builds,
type checks and all tests in tests/. The earlier catalog and inventory success
messages are expected. Look for the final 6.6.8 success message and exit code 0.
The customer and inventory design suites print their own totals.

To run only the nine new tests, use

    node --test tests/aura-customer-integration.test.mjs

This focused suite is already included in the full run. If customerRepository.ts
has uncommitted edits, inspect them with git diff and run the verification
command against the same working tree before committing. Neither command
stages, restores or commits any files.

## Scenarios

- Two worker threads use independent SQLite connections and real employee
  logins. A shared gate releases writers after authorization. Either can win.
- Equivalent phone formats collide across registrations and edits. Unrelated
  registrations with null phones can both succeed. Simultaneous edits of the
  same snapshot produce one success and one stale-record response.
- A role downgrade after preflight blocks a pending write. Injected SQLite
  failures verify rollback and release of the writer lock on all four writes.
- Linked invoice fixtures exercise discounted sales, split payments, returns,
  partial refunds, ledger integrity and historical snapshots after reopening.
  SQL creates the source invoices. Customer operations use the service.
- Standard and Pro sessions verify checkout field restrictions, active-only
  results, hidden phone digits, disabled sales access and lock handling.

The tests create temporary WAL databases and remove them on completion.
They cover the main process, not renderer screens or the IPC transport.

## Service setup and registration

Use the live permission service for the current authenticated session and the
same database connection as authentication. Keep the service in main.

```ts
import { createCustomerService } from './services/customerService.ts'

const customers = createCustomerService(db, permissions)
const result = customers.saveCustomer({
  mode: 'create',
  values: { name: 'منى', phone: '٠١٢٣٤٥٦٧٨٩٠', address: null, notes: null }
})
```

The caller supplies only the command. The service derives actorId from the
session and rechecks customers.manage using the same user object under the
SQLite write lock. Even a new session for the same ID cannot finish a pending
write. The existing read service applies role and feature checks before and
after reads. The repository enforces field, phone, snapshot and invoice rules.
A future IPC adapter must validate its sender and expose only named commands.

## Reading customer finances

Use createCustomerService(db, permissions) with the live permission
service. Both calls require customers.manage and invoices.all before and after
the read. Standard and Pro management can inspect existing obligations.
The checkout projection never includes financial fields.

- getCustomerBalance(customerId) returns owedMinor, refundDueMinor and
  balanceMinor in integer minor units. The first two are nonnegative.
  A positive net means the customer owes money. A negative net means the
  business owes a refund. Zero net does not guarantee every invoice is settled.
- getCustomerInvoices({ customerId, limit: 25 }) returns newest IDs first.
  When more is true, pass the last item ID as beforeId on the next request.
  Limits range from 1 to 100. The cursor is exclusive and applies only to
  the specified customer. New sales do not shift older pages.
- A missing customer returns NOT_FOUND. Existing customers without invoices
  have zero totals and empty history. Inactive customers retain both reads.
  Each call uses one SQLite statement. A later call can see new settlements.

| Invoice field | Meaning in minor units |
| --- | --- |
| soldMinor | Original lines after discounts |
| returnedMinor | Returned line amounts after allocated discounts |
| receivedMinor | All receipts across payment methods |
| refundedMinor | Refund payments already made |
| netMinor | soldMinor minus returnedMinor |
| paidMinor | receivedMinor minus refundedMinor |
| balanceMinor | netMinor minus paidMinor |

The invoice number, name and date are historical snapshots. Payment and
return totals reflect the current ledger. The SQL aggregates payment and
line rows separately. Each returned invoice is checked against sale_balances.
Customer totals are checked against customer_balances. Invalid amounts,
unsafe integer conversions and inconsistent totals fail with FAILED.
Refresh the source data or investigate database integrity before retrying.
These reads do not post payments, issue refunds or modify customer records.

## Changing customer status

Use an original complete customer snapshot from getCustomer. Always check the result before updating a form.

```ts
const original = customers.getCustomer(id)
if (!original.ok) return original
return customers.setCustomerActive({ expected: original.data, active: false })
```

For reactivation pass the latest archived snapshot and active true. Matching
requests for the current status return success without an update. Stale
profiles return STALE_RECORD. Refresh and review before retrying. A busy
writer returns BUSY. No transaction owned by the caller is committed.

- Every invoice must be settled before deactivation. Positive debt or a
  pending refund returns UNSETTLED_INVOICES even when the net is zero.
  The repository checks after BEGIN IMMEDIATE. SQLite independently checks
  transitions from active to inactive.
- Archived customers remain in management searches. Their IDs and phone
  reservations are retained. Reactivation rechecks phone format and uniqueness.
  Existing historical obligations can be settled even while inactive.
- Checkout search excludes inactive customers. Migration 017 also rejects
  new sales linked to an inactive or missing ID, including stale selections.
  Walk-in sales with null customer fields remain valid. Returns, payments
  and refunds on existing invoices are unaffected.
- The future checkout service must still resolve the active name and ID from
  the database within its posting transaction and enforce checkout permissions.

## Editing a customer

Call getCustomer(id) when opening the edit form. Retain the complete original
response data as expected and edit a separate copy of the four profile fields.
Pass the original snapshot unchanged. The service supplies employee identity.

```ts
const loaded = customers.getCustomer(id)
if (!loaded.ok) return loaded
const expected = loaded.data
const { name, phone, address, notes } = expected
return customers.saveCustomer({
  mode: 'edit',
  expected,
  values: { name, phone, address: newAddress, notes }
})
```

The repository validates the input, acquires BEGIN IMMEDIATE, rechecks the
actor, compares the original snapshot and verifies the stored row before
commit. Only name, phone, address and notes are updated. Pass null to clear
an optional field. The current customer can retain their own normalized phone.
Another owner, including an archived customer, produces DUPLICATE_PHONE.

On STALE_RECORD reload the profile, show the competing changes and let the
operator review the edit. Never automatically resubmit an old draft against a
new snapshot. Schema 17 has no monotonic revision, so a change followed by an
exact reversal cannot be distinguished from no change. INACTIVE blocks edits
to archived customers. BUSY leaves caller transactions intact. Historical
sales retain customer_name and customer_id even after a profile edit.

## Main-process usage

Use the customer service for caller-facing operations. Do not expose the
repository or accept caller-supplied authorization callbacks.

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
