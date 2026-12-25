export const rolesUsersMigration = {
  version: 2,
  name: 'Create roles and users',
  sql: `
    CREATE TABLE roles (
      id INTEGER PRIMARY KEY,
      code TEXT NOT NULL UNIQUE
        CHECK (length(trim(code)) > 0),
      name_en TEXT NOT NULL
        CHECK (length(trim(name_en)) > 0),
      name_ar TEXT NOT NULL
        CHECK (length(trim(name_ar)) > 0)
    ) STRICT;

    CREATE TABLE users (
      id INTEGER PRIMARY KEY,

      role_id INTEGER NOT NULL
        REFERENCES roles(id) ON DELETE RESTRICT,

      username TEXT NOT NULL COLLATE NOCASE UNIQUE
        CHECK (username = trim(username) AND length(username) > 0),

      display_name TEXT NOT NULL
        CHECK (length(trim(display_name)) > 0),

      password_hash TEXT NOT NULL
        CHECK (length(trim(password_hash)) > 0),

      is_active INTEGER NOT NULL DEFAULT 1
        CHECK (is_active IN (0, 1)),

      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,

      last_login_at TEXT
    ) STRICT;

    CREATE INDEX idx_users_role_id ON users(role_id);
  `
} as const
