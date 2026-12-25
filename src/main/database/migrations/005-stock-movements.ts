export const stockMovementsMigration = {
  version: 5,
  name: 'Create inventory movement ledger',
  sql: `
    -- Each row is a signed change in the variant's smallest measurement unit.
    -- Always let SQLite generate id. Future invoice lines can reference this id.
    CREATE TABLE stock_movements (
      id INTEGER PRIMARY KEY CHECK (id > 0),
      variant_id INTEGER NOT NULL REFERENCES product_variants(id) ON DELETE RESTRICT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      movement_type TEXT NOT NULL,
      quantity_change_scaled INTEGER NOT NULL,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

      CHECK (
        (movement_type IN ('opening', 'purchase', 'customer_return')
          AND quantity_change_scaled > 0)
        OR (movement_type IN ('sale', 'supplier_return', 'damage')
          AND quantity_change_scaled < 0)
        OR (movement_type = 'adjustment' AND quantity_change_scaled <> 0)
      ),
      CHECK (movement_type NOT IN ('damage', 'adjustment')
        OR length(trim(coalesce(notes, ''))) > 0)
    ) STRICT;

    CREATE INDEX idx_stock_variant_history ON stock_movements(variant_id, id);
    CREATE INDEX idx_stock_user ON stock_movements(user_id);

    -- Prevent replacing a row with INSERT OR REPLACE, even with recursive triggers off.
    CREATE TRIGGER stock_preserve_existing
    BEFORE INSERT ON stock_movements
    WHEN EXISTS (SELECT 1 FROM stock_movements WHERE id = NEW.id)
    BEGIN
      SELECT RAISE(ABORT, 'Movement ID already exists');
    END;

    CREATE TRIGGER stock_opening_first
    BEFORE INSERT ON stock_movements
    WHEN NEW.movement_type = 'opening' AND EXISTS (
      SELECT 1 FROM stock_movements WHERE variant_id = NEW.variant_id
    )
    BEGIN
      SELECT RAISE(ABORT, 'Opening stock must be the first movement');
    END;

    CREATE TRIGGER stock_prevent_negative
    BEFORE INSERT ON stock_movements
    WHEN NEW.quantity_change_scaled < 0 AND (
      SELECT coalesce(sum(quantity_change_scaled), 0)
      FROM stock_movements WHERE variant_id = NEW.variant_id
    ) + NEW.quantity_change_scaled < 0
    BEGIN
      SELECT RAISE(ABORT, 'Insufficient stock');
    END;

    CREATE TRIGGER stock_no_update BEFORE UPDATE ON stock_movements
    BEGIN
      SELECT RAISE(ABORT, 'Record a correction instead of editing stock history');
    END;

    CREATE TRIGGER stock_no_delete BEFORE DELETE ON stock_movements
    BEGIN
      SELECT RAISE(ABORT, 'Record a correction instead of deleting stock history');
    END;

    CREATE VIEW inventory_balances AS
    SELECT v.id AS variant_id, v.sku, u.code AS unit_code, u.decimal_places,
           coalesce(sum(m.quantity_change_scaled), 0) AS quantity_scaled,
           v.low_stock_threshold_scaled,
           coalesce(sum(m.quantity_change_scaled), 0) <= v.low_stock_threshold_scaled
             AS is_low_stock
    FROM product_variants AS v
    JOIN units AS u ON u.id = v.unit_id
    LEFT JOIN stock_movements AS m ON m.variant_id = v.id
    GROUP BY v.id;
  `
} as const
