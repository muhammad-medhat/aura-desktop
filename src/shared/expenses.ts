import type { CatalogName, OperationError, OperationResult } from './catalog'

export type ExpenseError = OperationError | 'DUPLICATE_CATEGORY' | 'INVALID_DATE' | 'INVALID_AMOUNT' | 'INVALID_METHOD'
  | 'INVALID_REASON' | 'ALREADY_VOIDED' | 'AMOUNT_OVERFLOW'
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

export type ExpenseMethod = 'cash' | 'card' | 'transfer' | 'wallet'
export interface ExpenseDraft {
  categoryId: number
  expenseDate: string // Local shop date, YYYY-MM-DD
  amountMinor: number
  method: ExpenseMethod
  description: string
  reference: string | null
}
// Supply exactly one amount representation. Stored and returned amounts are minor units.
export type RecordExpenseInput = ExpenseDraft | (Omit<ExpenseDraft,'amountMinor'> & {amount:string})

export interface ExpenseEmployee {
  id: number
  displayName: string
}
export interface Expense extends ExpenseDraft {
  id: number
  category: ExpenseCategory
  recordedBy: ExpenseEmployee
  createdAt: string // SQLite UTC
  voidInfo: {by:ExpenseEmployee, at:string, reason:string} | null
}

export interface ExpenseFilters {
  search?: string
  categoryId?: number
  employeeId?: number
  method?: ExpenseMethod
  from?: string
  to?: string
}
export interface ExpenseCursor {
  date: string
  id: number
  maxId: number
  scope: string
}
export interface ExpenseQuery extends ExpenseFilters {
  status?: 'active' | 'posted' | 'voided' | 'all'
  order?: 'asc' | 'desc'
  limit?: number
  cursor?: ExpenseCursor
}
export interface ExpensePage {
  items: readonly Expense[]
  more: boolean
  nextCursor: ExpenseCursor | null
}

export interface VoidExpenseInput {
  id: number
  reason: string
}

export interface ExpenseTotals {
  count: number
  totalMinor: number
}
export interface ExpenseSummary extends ExpenseTotals {
  byDay: readonly (ExpenseTotals & {date:string})[]
  byMonth: readonly (ExpenseTotals & {month:string})[]
  byCategory: readonly (ExpenseTotals & {category:ExpenseCategory})[]
  byEmployee: readonly (ExpenseTotals & {employee:ExpenseEmployee})[]
  byMethod: readonly (ExpenseTotals & {method:ExpenseMethod})[]
}
