import type { DatabaseSync } from 'node:sqlite'
import type { ExpenseResult } from '../../shared/expenses'
import { createExpenseRepository } from '../database/expenseRepository.ts'
import type { PermissionService } from './permissionService'

export type ExpenseService = ReturnType<typeof createExpenseRepository>

// Each request is bound to one login, including rechecks under the writer
// lock, immediately before commit, and after the read snapshot is closed.
export function createExpenseService(
  db: DatabaseSync, permissions: Pick<PermissionService, 'requirePermission'>
): ExpenseService {
  function execute<T>(run: (repo: ExpenseService) => ExpenseResult<T>): ExpenseResult<T> {
    let repo: ExpenseService
    try {
      const actor = permissions.requirePermission('expenses.manage')
      const {id,role} = actor
      if (!Number.isSafeInteger(id) || id < 1 || (role !== 'admin' && role !== 'manager')) {
        return {ok:false,code:'FORBIDDEN'}
      }
      repo = createExpenseRepository(db,{
        requirePermission(key) {
          const current = permissions.requirePermission(key)
          if (current !== actor || current.id !== id || current.role !== role) {
            throw new Error('FORBIDDEN')
          }
          return current
        }
      })
    } catch {
      return {ok:false,code:'FORBIDDEN'}
    }
    try {
      return run(repo)
    } catch {
      return {ok:false,code:'FAILED'}
    }
  }

  // Keep request validation and decimal parsing inside the same
  // transaction as expense verification. Forward extra arguments for rejection.
  const service: ExpenseService = {
    listCategories(...args) { return execute(r => r.listCategories(...args)) },
    getCategory(...args) { return execute(r => r.getCategory(...args)) },
    createCategory(...args) { return execute(r => r.createCategory(...args)) },
    renameCategory(...args) { return execute(r => r.renameCategory(...args)) },
    setCategoryActive(...args) { return execute(r => r.setCategoryActive(...args)) },
    record(...args) { return execute(r => r.record(...args)) },
    get(...args) { return execute(r => r.get(...args)) },
    history(...args) { return execute(r => r.history(...args)) },
    voidExpense(...args) { return execute(r => r.voidExpense(...args)) },
    summarize(...args) { return execute(r => r.summarize(...args)) }
  }
  return Object.freeze(service)
}
