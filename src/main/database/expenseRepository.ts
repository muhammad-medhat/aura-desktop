import type { DatabaseSync } from 'node:sqlite'
import { access } from '../editionIpc'

interface ExpenseInput {
  categoryId: number
  expenseDate: string
  amountMinor: number
  method: 'cash' | 'card' | 'transfer' | 'wallet'
  description: string
  reference?: string
}

// Main process only. Obtain userId from the authenticated session.
// Future IPC handlers must validate inputs and never expose the database.
export function createExpenseRepository(db: DatabaseSync) {
  return {
    categories() {
      access.requireFeature('expenses')
      return db.prepare('SELECT * FROM expense_categories ORDER BY id').all()
    },
    addCategory(ar: string | null, en: string | null) {
      access.requireFeature('expenses')
      return db.prepare('INSERT INTO expense_categories(name_ar,name_en) VALUES (?,?)')
        .run(ar?.trim() || null, en?.trim() || null).lastInsertRowid
    },
    setCategoryActive(id: number, active: boolean) {
      access.requireFeature('expenses')
      return db.prepare('UPDATE expense_categories SET is_active=? WHERE id=?')
        .run(active ? 1 : 0, id).changes
    },
    record(userId: number, item: ExpenseInput) {
      access.requireFeature('expenses')
      if (!Number.isSafeInteger(item.amountMinor) || item.amountMinor <= 0) {
        throw new Error('INVALID_AMOUNT')
      }
      return db.prepare(`
        INSERT INTO expenses(category_id,user_id,expense_date,amount_minor,method,description,reference)
        VALUES (?,?,?,?,?,?,?)
      `).run(item.categoryId, userId, item.expenseDate, item.amountMinor, item.method,
        item.description.trim(), item.reference ?? null).lastInsertRowid
    },
    list(from: string, to: string) {
      access.requireFeature('expenses')
      return db.prepare(`
        SELECT * FROM expenses WHERE expense_date BETWEEN ? AND ?
        ORDER BY expense_date DESC, id DESC
      `).all(from, to)
    },
    totals(from: string, to: string) {
      access.requireFeature('expenses')
      return db.prepare(`
        SELECT * FROM expense_daily_totals WHERE expense_date BETWEEN ? AND ?
        ORDER BY expense_date, category_id, method
      `).all(from, to)
    },
    voidExpense(userId: number, id: number, reason: string) {
      access.requireFeature('expenses')
      const result = db.prepare(`
        UPDATE expenses SET voided_at=CURRENT_TIMESTAMP, voided_by=?, void_reason=?
        WHERE id=? AND voided_at IS NULL
      `).run(userId, reason.trim(), id)
      if (!result.changes) throw new Error('EXPENSE_NOT_FOUND_OR_VOIDED')
    }
  }
}
