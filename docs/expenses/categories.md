# Step 6.12.2 — Expense categories

Apply over 6.12.1. Schema 19 remains unchanged. Use createExpenseRepository in the main process with the existing database connection and permission service. All five operations require expenses.manage and an active Pro administrator or manager. Packaged builds currently use Standard. This patch adds no renderer or IPC endpoint.

```ts
const expenses = createExpenseRepository(db, permissions)
const matches = expenses.listCategories({status:'all',search:'رسوم'})
const created = expenses.createCategory({nameAr:'رسوم بنكية',nameEn:'Bank fees'})
if (created.ok) {
  const edited = expenses.renameCategory({
    expected:created.data,
    names:{nameAr:'رسوم مصرفية',nameEn:'Bank charges'}
  })
  if (edited.ok) {
    const archived = expenses.setCategoryActive({expected:edited.data,active:false})
    if (archived.ok) {
      const restored = expenses.setCategoryActive({expected:archived.data,active:true})
    }
  }
}
```

Supply both name fields. Use null for a missing translation. At least one label is required. Labels are trimmed, normalized to Unicode NFC, and limited to 100 code points after collapsing repeated whitespace. Blank or control-only values are rejected.

listCategories defaults to active rows in ascending ID order. Use inactive or all to find archived categories. Omit search for an unfiltered list. Search is literal across both languages. English case, repeated whitespace, Arabic tatweel and common vowel marks are ignored. The repository uses the same comparison for duplicate detection within each language, including inactive names. Conflicts return DUPLICATE_CATEGORY without merging rows. Keep writes in the repository because raw SQL only enforces SQLite's built-in uniqueness rules.

Use getCategory(id) to refresh the full snapshot. Pass that snapshot unchanged as expected when editing or changing status. The writer acquires BEGIN IMMEDIATE, checks current fields, validates conflicts and verifies the stored result and login before commit. On STALE_RECORD reload and review changes. This compares field values, so an intervening change restored to the same values cannot be detected. A caller-owned transaction returns BUSY and stays open.

Deactivation prevents new expense assignments. Renames and status changes preserve expense IDs, amounts, dates, employee IDs and void records. Historical displays resolve the current category label because schema 19 stores a category ID only. Create a separate category when its business meaning changes.

Run `node --test tests/aura-expense-categories.test.mjs` and `npm run build` from the project root.
