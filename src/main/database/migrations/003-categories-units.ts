export const categoriesUnitsMigration = {
  version: 3,
  name: 'Create categories and measurement units',
  sql: `
    CREATE TABLE categories (
      id INTEGER PRIMARY KEY,
      name_ar TEXT UNIQUE CHECK (name_ar IS NULL OR length(trim(name_ar)) > 0),
      name_en TEXT COLLATE NOCASE UNIQUE CHECK (name_en IS NULL OR length(trim(name_en)) > 0),
      is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
      CHECK (name_ar IS NOT NULL OR name_en IS NOT NULL)
    ) STRICT;

    CREATE TABLE units (
      id INTEGER PRIMARY KEY,
      code TEXT NOT NULL COLLATE NOCASE UNIQUE
        CHECK (code = trim(code) AND length(code) > 0),
      name_ar TEXT NOT NULL CHECK (length(trim(name_ar)) > 0),
      name_en TEXT NOT NULL CHECK (length(trim(name_en)) > 0),
      decimal_places INTEGER NOT NULL DEFAULT 0 CHECK (decimal_places BETWEEN 0 AND 3),
      is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1))
    ) STRICT;

    -- Changing precision would reinterpret existing stock quantities.
    CREATE TRIGGER units_lock_precision
    BEFORE UPDATE OF decimal_places ON units
    WHEN NEW.decimal_places <> OLD.decimal_places
    BEGIN
      SELECT RAISE(ABORT, 'Unit precision is fixed. Create a new unit instead.');
    END;
  `
} as const
