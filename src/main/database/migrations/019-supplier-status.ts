export const supplierStatusMigration = {
  version: 19,
  name: 'Protect supplier archival and purchase assignments',
  sql: `
    CREATE TRIGGER supplier_require_settled BEFORE UPDATE OF is_active ON suppliers
    WHEN OLD.is_active=1 AND NEW.is_active=0 AND EXISTS (
      SELECT 1 FROM purchase_balances WHERE supplier_id=OLD.id AND balance_minor<>0
    )
    BEGIN SELECT RAISE(ABORT,'Unsettled supplier invoices'); END;

    CREATE TRIGGER purchase_require_active_supplier BEFORE INSERT ON purchases
    WHEN NOT EXISTS (
      SELECT 1 FROM suppliers WHERE id=NEW.supplier_id AND is_active=1 AND name=NEW.supplier_name
    )
    BEGIN SELECT RAISE(ABORT,'Supplier unavailable or name changed'); END;

    -- Preserve returns and settlements against existing invoices.
    CREATE TRIGGER purchase_line_require_active_supplier BEFORE INSERT ON purchase_items
    WHEN NEW.original_item_id IS NULL AND NOT EXISTS (
      SELECT 1 FROM purchases p JOIN suppliers s ON s.id=p.supplier_id
      WHERE p.id=NEW.purchase_id AND s.is_active=1
    )
    BEGIN SELECT RAISE(ABORT,'Supplier unavailable for purchase'); END;

    CREATE TRIGGER supplier_no_delete BEFORE DELETE ON suppliers
    BEGIN SELECT RAISE(ABORT,'Archive suppliers instead'); END;
    CREATE TRIGGER supplier_preserve_id BEFORE UPDATE OF id ON suppliers WHEN OLD.id<>NEW.id
    BEGIN SELECT RAISE(ABORT,'Immutable supplier ID'); END;
    CREATE TRIGGER supplier_no_replace BEFORE INSERT ON suppliers
    WHEN EXISTS (SELECT 1 FROM suppliers WHERE id=NEW.id)
    BEGIN SELECT RAISE(ABORT,'Existing supplier ID'); END;
  `
} as const
