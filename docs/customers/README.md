# Aura POS 6.6.1 | Customers repository design

Apply over 6.5.8. This package provides shared TypeScript types, a proposed
main-process contract and executable examples. No shipped migration, runtime
repository, IPC handler or screen changes in this step.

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

## Proposed registration and duplicate rules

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
- The current phone index is nonunique. Before enforcing uniqueness, scan all
  legacy rows using the same parser. Report invalid rows and collisions by ID
  for explicit resolution. Do not discard phones, merge people, or rewrite
  invoice links. Until resolved, block conflicting registration and phone edits.
  In a future migration, normalize approved rows under BEGIN IMMEDIATE, verify
  the scan again and create the following index atomically. Keep migration 006
  unchanged. Every writer must use the same canonicalization.

      CREATE UNIQUE INDEX uq_customers_phone_present
      ON customers(phone) WHERE phone IS NOT NULL;

## Search and pagination

Use nameKey from reference.mjs on both operands. It normalizes NFC, removes
tatweel and common Arabic vowel marks, folds case and collapses whitespace.
Keep distinct Arabic letters distinct. Register the helper per connection.
Use bound instr(name_key(name), ?) for literal substrings including % and _.
For phone-like searches normalize digit sets and separators, allowing partial
digits without applying the registration minimum. Never match an empty phone
fragment. Cap search at 150 code points. Reject blank checkout searches.
Management can omit search. Use a stable ORDER BY name_key(name), id before
LIMIT and OFFSET. Default to 25 rows, max 100, nonnegative safe offset.
Fetch one extra row for more. Substring searches can scan the table. Prefer
the indexed exact canonical match for a full phone lookup.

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

Tests use in-memory databases. The proposed index exists only in a test.
Next implement legacy phone preflight, canonicalization and registration,
then reads, updates and status changes, financial projections, service guards
and integration tests including concurrent duplicate submissions.
