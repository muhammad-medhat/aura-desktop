export const productsVariantsMigration = {
  version: 4,
  name: 'Create products and product variants',
  sql: `
    CREATE TABLE products (
      id INTEGER PRIMARY KEY,
      category_id INTEGER REFERENCES categories(id) ON DELETE RESTRICT,
      name_ar TEXT CHECK (name_ar IS NULL OR length(trim(name_ar)) > 0),
      name_en TEXT CHECK (name_en IS NULL OR length(trim(name_en)) > 0),
      is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CHECK (name_ar IS NOT NULL OR name_en IS NOT NULL)
    ) STRICT;

    CREATE INDEX idx_products_category ON products(category_id);

    -- A simple product has one variant with both variant names NULL.
    -- Prices are in minor currency units per whole measurement unit.
    -- Thresholds are scaled by 10 to the power of units.decimal_places.
    CREATE TABLE product_variants (
      id INTEGER PRIMARY KEY,
      product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
      unit_id INTEGER NOT NULL REFERENCES units(id) ON DELETE RESTRICT,
      name_ar TEXT CHECK (name_ar IS NULL OR length(trim(name_ar)) > 0),
      name_en TEXT CHECK (name_en IS NULL OR length(trim(name_en)) > 0),
      sku TEXT NOT NULL COLLATE NOCASE UNIQUE
        CHECK (sku = trim(sku) AND length(sku) > 0),
      barcode TEXT UNIQUE
        CHECK (barcode IS NULL OR (barcode = trim(barcode) AND length(barcode) > 0)),
      cost_minor INTEGER NOT NULL CHECK (cost_minor >= 0),
      price_minor INTEGER NOT NULL CHECK (price_minor >= 0),
      low_stock_threshold_scaled INTEGER NOT NULL DEFAULT 0
        CHECK (low_stock_threshold_scaled >= 0),
      is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) STRICT;

    CREATE INDEX idx_variants_product ON product_variants(product_id);
    CREATE INDEX idx_variants_unit ON product_variants(unit_id);

    CREATE UNIQUE INDEX idx_one_unnamed_variant
      ON product_variants(product_id)
      WHERE name_ar IS NULL AND name_en IS NULL;

    -- Keep historical stock quantities tied to the original unit.
    CREATE TRIGGER variants_lock_unit
    BEFORE UPDATE OF unit_id ON product_variants
    WHEN NEW.unit_id <> OLD.unit_id
    BEGIN
      SELECT RAISE(ABORT, 'Unit cannot change. Create a new variant instead.');
    END;
  `
} as const
