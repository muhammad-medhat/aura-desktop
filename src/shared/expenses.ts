import type { CatalogName, OperationError, OperationResult } from './catalog'

export type ExpenseError = OperationError | 'DUPLICATE_CATEGORY'
export type ExpenseResult<T> = OperationResult<T, ExpenseError>
export type ExpenseCategory = CatalogName & {id:number, active:boolean, createdAt:string}
export interface ExpenseCategoryFilter {
  search?: string
  status?: 'active' | 'inactive' | 'all'
}
export interface RenameExpenseCategory {
  expected: ExpenseCategory
  names: CatalogName
}
export interface SetExpenseCategoryActive {
  expected: ExpenseCategory
  active: boolean
}
