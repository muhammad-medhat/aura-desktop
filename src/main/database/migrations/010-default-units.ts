export const defaultUnitsMigration = {
  version: 10,
  name: 'Seed default measurement units',
  sql: `
    -- A scaled quantity is the displayed quantity times 10^decimal_places.
    -- Keep existing unit IDs, names, precision and activation status.
    INSERT INTO units (code, name_ar, name_en, decimal_places)
    VALUES
      ('pcs', 'قطعة', 'Piece', 0),
      ('kg', 'كيلوجرام', 'Kilogram', 3),
      ('g', 'جرام', 'Gram', 3),
      ('m', 'متر', 'Meter', 3),
      ('L', 'لتر', 'Liter', 3)
    ON CONFLICT(code) DO NOTHING;
  `
} as const
