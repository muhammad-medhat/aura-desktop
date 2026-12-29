export const staffPasswordMigration = {
  version: 14,
  name: 'Track required staff password changes',
  sql: `
    ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0
      CHECK (must_change_password IN (0, 1));

    UPDATE users SET must_change_password = 1
      WHERE last_login_at IS NULL AND role_id IN (
        SELECT id FROM roles WHERE code IN ('manager', 'cashier')
      );
  `
} as const
