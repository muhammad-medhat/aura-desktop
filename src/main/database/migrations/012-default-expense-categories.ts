export const defaultExpenseCategoriesMigration = {
  version: 12,
  name: 'Seed default expense categories',
  sql: `
    -- Both editions share these rows. The expense repository checks Pro access.
    -- Skip a category if either name already exists, even on an inactive row.
    INSERT INTO expense_categories (name_ar, name_en)
    VALUES
      ('الإيجار', 'Rent'),
      ('الكهرباء', 'Electricity'),
      ('المياه', 'Water'),
      ('الإنترنت', 'Internet'),
      ('الرواتب', 'Salaries'),
      ('المواصلات', 'Transportation'),
      ('الصيانة', 'Maintenance'),
      ('التسويق', 'Marketing'),
      ('التغليف', 'Packaging'),
      ('مصروفات أخرى', 'Other expenses')
    ON CONFLICT(name_ar) DO NOTHING
    ON CONFLICT(name_en) DO NOTHING;
  `
} as const
