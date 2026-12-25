// Post a complete invoice and its movements in one BEGIN IMMEDIATE transaction.
// Returns are additional lines against the original invoice. Never rewrite a purchase.
// Allocate invoice-wide discounts to individual purchase lines before inserting.
export const purchasesMigration = {
  version: 7,
  name: 'Create suppliers, purchases, purchase items and supplier payments',
  sql: `
    CREATE TABLE suppliers (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL CHECK (length(trim(name)) > 0),
      phone TEXT,
      address TEXT,
      notes TEXT,
      is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) STRICT;
    CREATE INDEX idx_suppliers_phone ON suppliers(phone);
    CREATE INDEX idx_suppliers_name ON suppliers(name COLLATE NOCASE);

    -- invoice_no is allocated by the purchasing service inside the transaction.
    CREATE TABLE purchases (
      id INTEGER PRIMARY KEY CHECK (id > 0),
      invoice_no TEXT NOT NULL COLLATE NOCASE UNIQUE
        CHECK (invoice_no = trim(invoice_no) AND length(invoice_no) > 0),
      supplier_id INTEGER NOT NULL REFERENCES suppliers(id),
      supplier_name TEXT NOT NULL CHECK (length(trim(supplier_name)) > 0),
      supplier_invoice_no TEXT COLLATE NOCASE
        CHECK (supplier_invoice_no IS NULL OR
          (supplier_invoice_no = trim(supplier_invoice_no) AND length(supplier_invoice_no) > 0)),
      user_id INTEGER NOT NULL REFERENCES users(id),
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (supplier_id, supplier_invoice_no)
    ) STRICT;
    CREATE INDEX idx_purchases_supplier ON purchases(supplier_id, created_at);
    CREATE INDEX idx_purchases_date ON purchases(created_at);
    CREATE INDEX idx_purchases_user ON purchases(user_id);

    -- Positive amounts for both directions. A return references the original line.
    -- Labels are invoice snapshots. For returns copy the original snapshots.
    CREATE TABLE purchase_items (
      id INTEGER PRIMARY KEY CHECK (id > 0),
      purchase_id INTEGER NOT NULL REFERENCES purchases(id),
      variant_id INTEGER NOT NULL REFERENCES product_variants(id),
      movement_id INTEGER NOT NULL UNIQUE REFERENCES stock_movements(id),
      original_item_id INTEGER REFERENCES purchase_items(id),
      sku TEXT NOT NULL CHECK (length(trim(sku)) > 0),
      item_name TEXT NOT NULL CHECK (length(trim(item_name)) > 0),
      unit_code TEXT NOT NULL CHECK (length(trim(unit_code)) > 0),
      quantity_scaled INTEGER NOT NULL CHECK (quantity_scaled > 0),
      unit_cost_minor INTEGER NOT NULL CHECK (unit_cost_minor >= 0),
      gross_minor INTEGER NOT NULL CHECK (gross_minor >= 0),
      discount_minor INTEGER NOT NULL DEFAULT 0 CHECK (discount_minor BETWEEN 0 AND gross_minor),
      total_minor INTEGER GENERATED ALWAYS AS (gross_minor - discount_minor) STORED,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) STRICT;
    CREATE INDEX idx_purchase_items_purchase ON purchase_items(purchase_id);
    CREATE INDEX idx_purchase_items_original ON purchase_items(original_item_id);
    CREATE INDEX idx_purchase_items_variant ON purchase_items(variant_id);

    -- payment = money sent to supplier, refund = money received from supplier.
    CREATE TABLE supplier_payments (
      id INTEGER PRIMARY KEY CHECK (id > 0),
      purchase_id INTEGER NOT NULL REFERENCES purchases(id),
      user_id INTEGER NOT NULL REFERENCES users(id),
      direction TEXT NOT NULL CHECK (direction IN ('payment','refund')),
      method TEXT NOT NULL CHECK (method IN ('cash','card','transfer','wallet')),
      amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
      reference TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) STRICT;
    CREATE INDEX idx_supplier_payments_purchase ON supplier_payments(purchase_id);
    CREATE INDEX idx_supplier_payments_date ON supplier_payments(created_at);
    CREATE INDEX idx_supplier_payments_user ON supplier_payments(user_id);

    -- Aggregate separately so split payments do not multiply line totals.
    CREATE VIEW purchase_balances AS
    WITH totals AS (
      SELECT s.id AS purchase_id, s.invoice_no, s.supplier_id,
        coalesce((SELECT sum(CASE WHEN original_item_id IS NULL
          THEN total_minor ELSE -total_minor END)
          FROM purchase_items WHERE purchase_id = s.id),0) AS net_minor,
        coalesce((SELECT sum(CASE direction WHEN 'payment'
          THEN amount_minor ELSE -amount_minor END)
          FROM supplier_payments WHERE purchase_id = s.id),0) AS paid_minor
      FROM purchases s
    )
    SELECT *, net_minor - paid_minor AS balance_minor FROM totals;

    -- Positive means owed to the supplier. Negative means a refund is pending.
    CREATE VIEW supplier_balances AS
      SELECT c.id AS supplier_id, coalesce(sum(b.balance_minor),0) AS balance_minor
      FROM suppliers c LEFT JOIN purchase_balances b ON b.supplier_id = c.id
      GROUP BY c.id;

    CREATE TRIGGER check_purchase_line BEFORE INSERT ON purchase_items
    BEGIN
      SELECT RAISE(ABORT,'Duplicate line or movement') WHERE EXISTS (
        SELECT 1 FROM purchase_items WHERE id = NEW.id OR movement_id = NEW.movement_id
      );
      SELECT RAISE(ABORT,'Stock movement mismatch') WHERE NOT EXISTS (
        SELECT 1 FROM stock_movements m
        WHERE m.id = NEW.movement_id AND m.variant_id = NEW.variant_id
          AND ((NEW.original_item_id IS NULL AND m.movement_type = 'purchase'
                AND m.quantity_change_scaled = NEW.quantity_scaled)
            OR (NEW.original_item_id IS NOT NULL AND m.movement_type = 'supplier_return'
                AND m.quantity_change_scaled = -NEW.quantity_scaled))
      );
      -- Round half up per line. Reject integer overflow before division.
      SELECT RAISE(ABORT,'Incorrect line gross') WHERE NEW.original_item_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM product_variants v JOIN (
            SELECT id, code, CASE decimal_places WHEN 0 THEN 1 WHEN 1 THEN 10
              WHEN 2 THEN 100 WHEN 3 THEN 1000 END AS scale FROM units
          ) u ON v.unit_id = u.id
          WHERE v.id = NEW.variant_id AND v.sku = NEW.sku AND u.code = NEW.unit_code
            AND typeof(NEW.unit_cost_minor * NEW.quantity_scaled + scale/2) = 'integer'
            AND NEW.gross_minor = (NEW.unit_cost_minor * NEW.quantity_scaled + scale/2)/scale
        );
    END;

    -- Cumulative rounding allocates every last minor unit on a full return.
    CREATE TRIGGER check_purchase_return_line BEFORE INSERT ON purchase_items
    WHEN NEW.original_item_id IS NOT NULL
    BEGIN
      SELECT RAISE(ABORT,'Invalid return quantity, amount or original line')
      WHERE NOT EXISTS (
        SELECT 1 FROM purchase_items o CROSS JOIN (
          SELECT coalesce(sum(quantity_scaled),0) AS qty,
                 coalesce(sum(discount_minor),0) AS disc,
                 coalesce(sum(total_minor),0) AS net
          FROM purchase_items WHERE original_item_id = NEW.original_item_id
        ) r
        WHERE o.id = NEW.original_item_id AND o.original_item_id IS NULL
          AND o.purchase_id = NEW.purchase_id AND o.variant_id = NEW.variant_id
          AND o.unit_cost_minor = NEW.unit_cost_minor
          AND o.sku = NEW.sku AND o.item_name = NEW.item_name AND o.unit_code = NEW.unit_code
          AND NEW.quantity_scaled <= o.quantity_scaled - r.qty
          AND typeof(o.gross_minor * (r.qty + NEW.quantity_scaled) + o.quantity_scaled/2) = 'integer'
          AND NEW.discount_minor = (o.discount_minor * (r.qty + NEW.quantity_scaled)
            + o.quantity_scaled/2)/o.quantity_scaled - r.disc
          AND NEW.gross_minor - NEW.discount_minor = (o.total_minor * (r.qty + NEW.quantity_scaled)
            + o.quantity_scaled/2)/o.quantity_scaled - r.net
      );
    END;

    CREATE TRIGGER check_supplier_payment BEFORE INSERT ON supplier_payments
    BEGIN
      SELECT RAISE(ABORT,'Payment ID already exists')
        WHERE EXISTS (SELECT 1 FROM supplier_payments WHERE id = NEW.id);
      SELECT RAISE(ABORT,'Payment or refund exceeds balance') WHERE NOT EXISTS (
        SELECT 1 FROM purchase_balances WHERE purchase_id = NEW.purchase_id
          AND ((NEW.direction = 'payment' AND NEW.amount_minor <= balance_minor)
            OR (NEW.direction = 'refund' AND NEW.amount_minor <= -balance_minor))
      );
    END;

    CREATE TRIGGER preserve_purchase_invoice BEFORE INSERT ON purchases
    WHEN EXISTS (SELECT 1 FROM purchases WHERE id = NEW.id OR invoice_no = NEW.invoice_no
      OR (supplier_id = NEW.supplier_id AND supplier_invoice_no = NEW.supplier_invoice_no))
    BEGIN SELECT RAISE(ABORT,'Invoice already exists'); END;
    CREATE TRIGGER purchases_no_update BEFORE UPDATE ON purchases
    BEGIN SELECT RAISE(ABORT,'Invoice is immutable'); END;
    CREATE TRIGGER purchases_no_delete BEFORE DELETE ON purchases
    BEGIN SELECT RAISE(ABORT,'Invoice is immutable'); END;
    CREATE TRIGGER purchase_items_no_update BEFORE UPDATE ON purchase_items
    BEGIN SELECT RAISE(ABORT,'Record a return instead'); END;
    CREATE TRIGGER purchase_items_no_delete BEFORE DELETE ON purchase_items
    BEGIN SELECT RAISE(ABORT,'Record a return instead'); END;
    CREATE TRIGGER supplier_payments_no_update BEFORE UPDATE ON supplier_payments
    BEGIN SELECT RAISE(ABORT,'Payment is immutable'); END;
    CREATE TRIGGER supplier_payments_no_delete BEFORE DELETE ON supplier_payments
    BEGIN SELECT RAISE(ABORT,'Payment is immutable'); END;
  `
} as const
