export const expensesMigration = {
  version: 8,
  name: 'Create expense categories and expenses',
  sql: `
    CREATE TABLE expense_categories (
      id INTEGER PRIMARY KEY CHECK (id > 0),
      name_ar TEXT UNIQUE CHECK (name_ar IS NULL OR
        (name_ar = trim(name_ar) AND length(name_ar) > 0)),
      name_en TEXT COLLATE NOCASE UNIQUE CHECK (name_en IS NULL OR
        (name_en = trim(name_en) AND length(name_en) > 0)),
      is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0,1)),
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CHECK (name_ar IS NOT NULL OR name_en IS NOT NULL)
    ) STRICT;

    -- Paid operating costs only. Keep merchandise purchases in purchases.
    -- expense_date is the shop's local business date. created_at is UTC.
    CREATE TABLE expenses (
      id INTEGER PRIMARY KEY CHECK (id > 0),
      category_id INTEGER NOT NULL REFERENCES expense_categories(id) ON DELETE RESTRICT,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
      expense_date TEXT NOT NULL CHECK (
        length(expense_date) = 10 AND expense_date GLOB '????-??-??'
        AND date(expense_date, '+0 days') IS expense_date
      ),
      amount_minor INTEGER NOT NULL CHECK (amount_minor BETWEEN 1 AND 9007199254740991),
      method TEXT NOT NULL CHECK (method IN ('cash','card','transfer','wallet')),
      description TEXT NOT NULL CHECK (length(trim(description)) > 0),
      reference TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      voided_by INTEGER REFERENCES users(id) ON DELETE RESTRICT,
      voided_at TEXT,
      void_reason TEXT,
      CHECK ((voided_at IS NULL AND voided_by IS NULL AND void_reason IS NULL)
        OR (voided_at IS NOT NULL AND voided_by IS NOT NULL
          AND length(trim(coalesce(void_reason,''))) > 0))
    ) STRICT;

    CREATE INDEX idx_expenses_date ON expenses(expense_date);
    CREATE INDEX idx_expenses_category_date ON expenses(category_id, expense_date);
    CREATE INDEX idx_expenses_user ON expenses(user_id);
    CREATE INDEX idx_expenses_void_user ON expenses(voided_by);

    CREATE TRIGGER expenses_check_insert BEFORE INSERT ON expenses
    BEGIN
      SELECT RAISE(ABORT,'Inactive or missing expense category') WHERE NOT EXISTS
        (SELECT 1 FROM expense_categories WHERE id = NEW.category_id AND is_active = 1);
      SELECT RAISE(ABORT,'Cannot replace or insert voided expense')
        WHERE NEW.voided_at IS NOT NULL OR EXISTS (SELECT 1 FROM expenses WHERE id = NEW.id);
    END;

    CREATE TRIGGER expenses_void_only BEFORE UPDATE ON expenses
    WHEN OLD.voided_at IS NOT NULL OR NEW.voided_at IS NULL
      OR NEW.id IS NOT OLD.id OR NEW.category_id IS NOT OLD.category_id
      OR NEW.user_id IS NOT OLD.user_id OR NEW.expense_date IS NOT OLD.expense_date
      OR NEW.amount_minor IS NOT OLD.amount_minor OR NEW.method IS NOT OLD.method
      OR NEW.description IS NOT OLD.description OR NEW.reference IS NOT OLD.reference
      OR NEW.created_at IS NOT OLD.created_at
    BEGIN SELECT RAISE(ABORT,'Only a single void is allowed'); END;

    CREATE TRIGGER expenses_no_delete BEFORE DELETE ON expenses
    BEGIN SELECT RAISE(ABORT,'Void the expense instead'); END;

    CREATE VIEW expense_daily_totals AS
      SELECT expense_date, category_id, method, sum(amount_minor) AS total_minor
      FROM expenses WHERE voided_at IS NULL
      GROUP BY expense_date, category_id, method;
  `
} as const
