// Post a complete invoice and its movements in one BEGIN IMMEDIATE transaction.
// Returns are additional lines against the original invoice. Never rewrite a sale.
// Allocate invoice-wide discounts to individual sale lines before inserting.
export const salesMigration = {
  version: 6,
  name: 'Create customers, sales, sale items and payments',
  sql: `
    CREATE TABLE customers (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL CHECK (length(trim(name)) > 0),
      phone TEXT,
      address TEXT,
      notes TEXT,
      is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) STRICT;
    CREATE INDEX idx_customers_phone ON customers(phone);
    CREATE INDEX idx_customers_name ON customers(name COLLATE NOCASE);

    -- invoice_no is allocated by the checkout service inside the transaction.
    CREATE TABLE sales (
      id INTEGER PRIMARY KEY CHECK (id > 0),
      invoice_no TEXT NOT NULL COLLATE NOCASE UNIQUE
        CHECK (invoice_no = trim(invoice_no) AND length(invoice_no) > 0),
      customer_id INTEGER REFERENCES customers(id),
      customer_name TEXT,
      user_id INTEGER NOT NULL REFERENCES users(id),
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CHECK ((customer_id IS NULL AND customer_name IS NULL)
        OR (customer_id IS NOT NULL AND length(trim(coalesce(customer_name,''))) > 0))
    ) STRICT;
    CREATE INDEX idx_sales_customer ON sales(customer_id, created_at);
    CREATE INDEX idx_sales_date ON sales(created_at);
    CREATE INDEX idx_sales_user ON sales(user_id);

    -- Positive amounts for both directions. A return references the original line.
    -- Labels are invoice snapshots. For returns copy the original snapshots.
    CREATE TABLE sale_items (
      id INTEGER PRIMARY KEY CHECK (id > 0),
      sale_id INTEGER NOT NULL REFERENCES sales(id),
      variant_id INTEGER NOT NULL REFERENCES product_variants(id),
      movement_id INTEGER NOT NULL UNIQUE REFERENCES stock_movements(id),
      original_item_id INTEGER REFERENCES sale_items(id),
      sku TEXT NOT NULL CHECK (length(trim(sku)) > 0),
      item_name TEXT NOT NULL CHECK (length(trim(item_name)) > 0),
      unit_code TEXT NOT NULL CHECK (length(trim(unit_code)) > 0),
      quantity_scaled INTEGER NOT NULL CHECK (quantity_scaled > 0),
      unit_price_minor INTEGER NOT NULL CHECK (unit_price_minor >= 0),
      unit_cost_minor INTEGER NOT NULL CHECK (unit_cost_minor >= 0),
      gross_minor INTEGER NOT NULL CHECK (gross_minor >= 0),
      discount_minor INTEGER NOT NULL DEFAULT 0 CHECK (discount_minor BETWEEN 0 AND gross_minor),
      total_minor INTEGER GENERATED ALWAYS AS (gross_minor - discount_minor) STORED,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) STRICT;
    CREATE INDEX idx_items_sale ON sale_items(sale_id);
    CREATE INDEX idx_items_original ON sale_items(original_item_id);
    CREATE INDEX idx_items_variant ON sale_items(variant_id);

    CREATE TABLE payments (
      id INTEGER PRIMARY KEY CHECK (id > 0),
      sale_id INTEGER NOT NULL REFERENCES sales(id),
      user_id INTEGER NOT NULL REFERENCES users(id),
      direction TEXT NOT NULL CHECK (direction IN ('receipt','refund')),
      method TEXT NOT NULL CHECK (method IN ('cash','card','transfer','wallet')),
      amount_minor INTEGER NOT NULL CHECK (amount_minor > 0),
      reference TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) STRICT;
    CREATE INDEX idx_payments_sale ON payments(sale_id);
    CREATE INDEX idx_payments_date ON payments(created_at);
    CREATE INDEX idx_payments_user ON payments(user_id);

    -- Aggregate separately so split payments do not multiply line totals.
    CREATE VIEW sale_balances AS
    WITH totals AS (
      SELECT s.id AS sale_id, s.invoice_no, s.customer_id,
        coalesce((SELECT sum(CASE WHEN original_item_id IS NULL
          THEN total_minor ELSE -total_minor END)
          FROM sale_items WHERE sale_id = s.id),0) AS net_minor,
        coalesce((SELECT sum(CASE direction WHEN 'receipt'
          THEN amount_minor ELSE -amount_minor END)
          FROM payments WHERE sale_id = s.id),0) AS paid_minor
      FROM sales s
    )
    SELECT *, net_minor - paid_minor AS balance_minor FROM totals;

    -- Positive means owed by customer. Negative means a refund is pending.
    CREATE VIEW customer_balances AS
      SELECT c.id AS customer_id, coalesce(sum(b.balance_minor),0) AS balance_minor
      FROM customers c LEFT JOIN sale_balances b ON b.customer_id = c.id
      GROUP BY c.id;

    CREATE TRIGGER check_sale_line BEFORE INSERT ON sale_items
    BEGIN
      SELECT RAISE(ABORT,'Duplicate line or movement') WHERE EXISTS (
        SELECT 1 FROM sale_items WHERE id = NEW.id OR movement_id = NEW.movement_id
      );
      SELECT RAISE(ABORT,'Stock movement mismatch') WHERE NOT EXISTS (
        SELECT 1 FROM stock_movements m
        WHERE m.id = NEW.movement_id AND m.variant_id = NEW.variant_id
          AND ((NEW.original_item_id IS NULL AND m.movement_type = 'sale'
                AND m.quantity_change_scaled = -NEW.quantity_scaled)
            OR (NEW.original_item_id IS NOT NULL AND m.movement_type = 'customer_return'
                AND m.quantity_change_scaled = NEW.quantity_scaled))
      );
      -- Round half up per line. Reject integer overflow before division.
      SELECT RAISE(ABORT,'Incorrect line gross') WHERE NEW.original_item_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM product_variants v JOIN (
            SELECT id, CASE decimal_places WHEN 0 THEN 1 WHEN 1 THEN 10
              WHEN 2 THEN 100 WHEN 3 THEN 1000 END AS scale FROM units
          ) u ON v.unit_id = u.id
          WHERE v.id = NEW.variant_id
            AND typeof(NEW.unit_price_minor * NEW.quantity_scaled + scale/2) = 'integer'
            AND NEW.gross_minor = (NEW.unit_price_minor * NEW.quantity_scaled + scale/2)/scale
        );
    END;

    -- Cumulative rounding allocates every last minor unit on a full return.
    CREATE TRIGGER check_return_line BEFORE INSERT ON sale_items
    WHEN NEW.original_item_id IS NOT NULL
    BEGIN
      SELECT RAISE(ABORT,'Invalid return quantity, amount or original line')
      WHERE NOT EXISTS (
        SELECT 1 FROM sale_items o CROSS JOIN (
          SELECT coalesce(sum(quantity_scaled),0) AS qty,
                 coalesce(sum(discount_minor),0) AS disc,
                 coalesce(sum(total_minor),0) AS net
          FROM sale_items WHERE original_item_id = NEW.original_item_id
        ) r
        WHERE o.id = NEW.original_item_id AND o.original_item_id IS NULL
          AND o.sale_id = NEW.sale_id AND o.variant_id = NEW.variant_id
          AND o.unit_price_minor = NEW.unit_price_minor AND o.unit_cost_minor = NEW.unit_cost_minor
          AND o.sku = NEW.sku AND o.item_name = NEW.item_name AND o.unit_code = NEW.unit_code
          AND NEW.quantity_scaled <= o.quantity_scaled - r.qty
          AND typeof(o.gross_minor * (r.qty + NEW.quantity_scaled) + o.quantity_scaled/2) = 'integer'
          AND NEW.discount_minor = (o.discount_minor * (r.qty + NEW.quantity_scaled)
            + o.quantity_scaled/2)/o.quantity_scaled - r.disc
          AND NEW.gross_minor - NEW.discount_minor = (o.total_minor * (r.qty + NEW.quantity_scaled)
            + o.quantity_scaled/2)/o.quantity_scaled - r.net
      );
    END;

    CREATE TRIGGER check_payment BEFORE INSERT ON payments
    BEGIN
      SELECT RAISE(ABORT,'Payment ID already exists')
        WHERE EXISTS (SELECT 1 FROM payments WHERE id = NEW.id);
      SELECT RAISE(ABORT,'Payment or refund exceeds balance') WHERE NOT EXISTS (
        SELECT 1 FROM sale_balances WHERE sale_id = NEW.sale_id
          AND ((NEW.direction = 'receipt' AND NEW.amount_minor <= balance_minor)
            OR (NEW.direction = 'refund' AND NEW.amount_minor <= -balance_minor))
      );
    END;

    CREATE TRIGGER preserve_invoice BEFORE INSERT ON sales
    WHEN EXISTS (SELECT 1 FROM sales WHERE id = NEW.id OR invoice_no = NEW.invoice_no)
    BEGIN SELECT RAISE(ABORT,'Invoice already exists'); END;
    CREATE TRIGGER sales_no_update BEFORE UPDATE ON sales
    BEGIN SELECT RAISE(ABORT,'Invoice is immutable'); END;
    CREATE TRIGGER sales_no_delete BEFORE DELETE ON sales
    BEGIN SELECT RAISE(ABORT,'Invoice is immutable'); END;
    CREATE TRIGGER items_no_update BEFORE UPDATE ON sale_items
    BEGIN SELECT RAISE(ABORT,'Record a return instead'); END;
    CREATE TRIGGER items_no_delete BEFORE DELETE ON sale_items
    BEGIN SELECT RAISE(ABORT,'Record a return instead'); END;
    CREATE TRIGGER payments_no_update BEFORE UPDATE ON payments
    BEGIN SELECT RAISE(ABORT,'Payment is immutable'); END;
    CREATE TRIGGER payments_no_delete BEFORE DELETE ON payments
    BEGIN SELECT RAISE(ABORT,'Payment is immutable'); END;
  `
} as const
