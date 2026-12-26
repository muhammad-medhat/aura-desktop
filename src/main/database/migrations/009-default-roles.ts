export const defaultRolesMigration = {
  version: 9,
  name: 'Seed default user roles',
  sql: `
    -- Look up roles by code. Existing IDs and customized names stay unchanged.
    INSERT INTO roles (code, name_en, name_ar)
    VALUES
      ('admin', 'Administrator', 'مدير النظام'),
      ('manager', 'Store Manager', 'مدير المتجر'),
      ('cashier', 'Cashier', 'كاشير')
    ON CONFLICT(code) DO NOTHING;
  `
} as const
