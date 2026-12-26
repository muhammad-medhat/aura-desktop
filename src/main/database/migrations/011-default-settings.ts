export const defaultSettingsMigration = {
  version: 11,
  name: 'Seed default system settings',
  sql: `
    -- All values are text. Parse booleans explicitly ('1' = enabled).
    -- Empty store fields are completed by the owner during setup.
    INSERT INTO settings (key, value) VALUES
      ('store.name_ar', ''),
      ('store.name_en', ''),
      ('store.phone', ''),
      ('store.address', ''),
      ('store.tax_number', ''),
      ('currency.code', 'EGP'),
      ('currency.decimal_places', '2'),

      -- Formatting only. Allocate unique numbers in the invoice transaction.
      ('invoice.sales_prefix', 'INV-'),
      ('invoice.purchases_prefix', 'PUR-'),
      ('invoice.number_width', '6'),
      ('invoice.start_number', '1'),

      -- An empty printer name means use the system default.
      ('printing.printer_name', ''),
      ('printing.paper_size', '80mm'),
      ('printing.copies', '1'),
      ('printing.auto_print', '0'),
      ('printing.language', 'ar'),
      ('printing.footer_ar', 'شكراً لزيارتكم'),
      ('printing.footer_en', 'Thank you for shopping with us'),

      -- Threshold is in whole units. Scale it for each NEW variant only.
      ('inventory.default_unit_code', 'pcs'),
      ('inventory.default_low_stock_threshold', '5'),
      ('inventory.low_stock_alerts', '1')
    ON CONFLICT(key) DO NOTHING;
  `
} as const
