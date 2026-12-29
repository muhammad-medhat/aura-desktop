export const saleVariantSnapshotMigration = {
  version: 13,
  name: 'Validate SKU and measurement unit on new sale lines',
  sql: `
    -- Lookup can be case-insensitive, but printed invoice values must be exact.
    -- Returns still use check_return_line and the original invoice snapshot.
    CREATE TRIGGER check_sale_variant_snapshot
    BEFORE INSERT ON sale_items
    WHEN NEW.original_item_id IS NULL AND NOT EXISTS (
      SELECT 1
      FROM product_variants AS v JOIN units AS u ON u.id = v.unit_id
      WHERE v.id = NEW.variant_id
        AND v.sku COLLATE BINARY = NEW.sku
        AND u.code COLLATE BINARY = NEW.unit_code
    )
    BEGIN
      SELECT RAISE(ABORT, 'Sale SKU or unit mismatch');
    END;
  `
} as const
