# Aura POS 6.8.8 | Returns and refunds integration checks

Extract the four files at the project root over 6.8.7. No production or schema
changes are included. Use Node 24 with the project's dependencies installed.

## Run the checks

Run the complete verification from the folder containing package.json.

    node scripts/verify-returns.cjs

The script checks for the required test files, runs the returns design tests
and contract checks, then invokes the existing sales verification chain.
That chain covers customer, inventory and sales design checks, migrations,
TypeScript, the production build and the full test directory. An unsuccessful
step stops the runner. Look for this final line on success.

    PASS Step 6.8.8 returns and refunds integration and regression checks.

For just the new integration tests run

    node --test tests/aura-returns-integration.test.mjs

## What the integration tests verify

Each test creates a temporary SQLite database with WAL and foreign keys,
applies migrations, creates password-protected employees, and sells real
fixture products through the checkout service. Tests call the main-process
returns and customer services. They never open a shop database.

| Scenario | Required result |
| --- | --- |
| Two employees return 0.625 m against the same quote | Stock rises once. One cash and one card entry belong to the winning employee. The stale request cannot be replayed. |
| Two employees settle the same pending amount | Only one payout succeeds. Stock and original items remain unchanged. An excessive follow-up is refused. |
| Concurrent Pro returns on different invoices | Both can commit. Equal debt and pending refunds remain independently visible even at a zero net balance. |
| Manager demoted after initial authorization | The write fails, and a cashier cannot use the history or posting operations. |
| Second payout fails or a deferred constraint fails at commit | Stock, invoice lines, payments, customer balances and settings match their prior values. A clean retry after confirmed rollback succeeds. |
| A new return competes with a payout on one invoice | One revision wins. A newly reviewed request can finish the other operation. History and pending funds agree. |

Each worker owns a login and a separate connection. A shared gate releases
the workers only after initial authorization. Assertions do not assume a
particular winner. A fresh connection checks committed data, foreign keys
and SQLite integrity. The forced failure triggers exist only in a test database.

## Scope

These checks cover backend recording and accounting. Real provider reversals,
cash drawer hardware, IPC and renderer flows require separate integration.
The intentional retry exercises a verified rollback in a disposable database.
Never automatically replay a customer payout after an ambiguous result.
