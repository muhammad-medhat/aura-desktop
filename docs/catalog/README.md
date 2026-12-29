# Aura POS — Step 6.4.1: repository design

Design-only package. No existing files are replaced. The reference TypeScript module is a proposed implementation, not an integrated patch. Confirm shared types and repository conventions before adopting it.

## Data model
Use existing products, product_variants, units, categories, stock_movements and inventory_balances. No migration is proposed. A simple product has exactly one unnamed variant; a variable product has one or more named variants. Never mix the two. Each variant owns its SKU, optional barcode, unit, prices and threshold. Product names and named variant names require at least one language.

## Creation contract
Create the entire aggregate in one BEGIN IMMEDIATE transaction; roll back on any failure. Validate active category (if supplied), active units, and authenticated active actor at service boundary. The repository receives the trusted actor ID, not renderer-supplied identity. Use parameterized SQL. Never use INSERT OR REPLACE. SKU is globally unique case-insensitively; generated SKU uses random UUID, with database uniqueness as final authority. Barcode is optional, trimmed, case-sensitive per existing schema, and globally unique even for inactive variants. Preserve leading zeros. Reject duplicate variant names within the aggregate. Prices are nonnegative safe integers in minor currency units per whole unit; selling below cost is permitted. Quantities are nonnegative safe integers already scaled according to unit precision; conversion and fractional validation belong at service boundary. Positive opening stock is one opening ledger row per variant; zero creates no row. Never update or delete ledger history.

## Future operations
Get by product ID with variants and balances; exact SKU lookup (NOCASE), exact barcode lookup; paginated search by names/SKU/barcode/category/status; update names, category, prices and thresholds; add named variants only to variable products; deactivate/reactivate without deleting historical records. Keep unit immutable. Do not permit simple/variable conversion until an explicit policy is designed. Stock corrections use the inventory service, never product updates. Enforce session, roles and edition at service layer; do not expose database access through IPC.

## Acceptance tests for integration
Simple and variable creation; bilingual names; missing names; mixed variant shapes; duplicate SKU including case differences; duplicate barcode including inactive records; leading zeros; null barcodes; generated SKU uniqueness; invalid prices and quantities; inactive category/unit; rollback when second variant fails; zero opening stock; positive fractional scaled opening stock; ledger balances; concurrent writers; immutable unit; no regression of previous catalog tests.

Reference module has not been typechecked or run against the full project. Verify current schema and shared types before integration.
