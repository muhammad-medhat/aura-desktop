import type { CatalogName, OperationError, OperationResult } from '../../src/shared/catalog'

export type ExpenseError = OperationError | 'DUPLICATE_CATEGORY' | 'INVALID_DATE' |
  'INVALID_AMOUNT' | 'INVALID_METHOD' | 'INVALID_REASON' | 'ALREADY_VOIDED' | 'AMOUNT_OVERFLOW'
export type Result<T> = OperationResult<T, ExpenseError>
export type Method = 'cash' | 'card' | 'transfer' | 'wallet'
export type Category = CatalogName & {id:number, active:boolean, createdAt:string}
export interface Employee { id:number; displayName:string }
export interface ExpenseDraft {
  categoryId:number
  expenseDate:string // Shop business date, YYYY-MM-DD
  amountMinor:number
  method:Method
  description:string
  reference:string|null
}
export interface Expense extends ExpenseDraft {
  id:number
  category:Category
  recordedBy:Employee
  createdAt:string
  voidInfo:{by:Employee, at:string, reason:string}|null
}
export interface Filters {
  from?:string
  to?:string
  categoryId?:number
  employeeId?:number
  method?:Method
}
export interface ExpenseQuery extends Filters {
  status?:'posted'|'voided'|'all'
  cursor?:{date:string, id:number, scope:string}
  limit?:number
}
export interface Totals { count:number; totalMinor:number }
export interface ExpenseSummary extends Totals {
  byCategory:readonly (Totals & {category:Category})[]
  byMethod:readonly (Totals & {method:Method})[]
  byEmployee:readonly (Totals & {employee:Employee})[]
  byDay:readonly (Totals & {date:string})[]
}
export interface ExpenseRepository {
  listCategories(filter?:{search?:string, status?:'active'|'inactive'|'all'}):Result<readonly Category[]>
  getCategory(id:number):Result<Category>
  createCategory(names:CatalogName):Result<Category>
  renameCategory(input:{expected:Category, names:CatalogName}):Result<Category>
  setCategoryActive(input:{expected:Category, active:boolean}):Result<Category>
  record(input:ExpenseDraft):Result<Expense>
  get(id:number):Result<Expense>
  history(filter?:ExpenseQuery):Result<{items:readonly Expense[], nextCursor:NonNullable<ExpenseQuery['cursor']>|null}>
  voidExpense(input:{id:number, reason:string}):Result<Expense>
  summarize(filter?:Filters):Result<ExpenseSummary>
}
