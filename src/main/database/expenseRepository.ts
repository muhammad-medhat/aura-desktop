import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { isProxy } from 'node:util/types'
import type { PermissionService } from '../services/permissionService'
import type { CatalogName } from '../../shared/catalog'
import type { Expense, ExpenseDraft, ExpenseCategory, ExpenseCategoryFilter, ExpenseError, ExpenseResult,
  RenameExpenseCategory, SetExpenseCategoryActive } from '../../shared/expenses'
import { nameKey } from './contactSearch.ts'

class ExpenseFailure extends Error {
  readonly code: ExpenseError
  constructor(code: ExpenseError) { super(code); this.code = code }
}
function check(value: unknown, code: ExpenseError = 'INVALID_INPUT'): asserts value {
  if (!value) throw new ExpenseFailure(code)
}
function fields(value: unknown, keys: string[], optional = false) {
  check(value && typeof value === 'object' && !isProxy(value) && !Array.isArray(value))
  const proto = Object.getPrototypeOf(value)
  check(proto === null || proto === Object.prototype)
  const own = Reflect.ownKeys(value)
  check(optional || keys.length === own.length)
  for (const key of own) {
    const d = Object.getOwnPropertyDescriptor(value,key)
    check(typeof key === 'string' && keys.includes(key) && d?.enumerable && 'value' in d)
  }
}
const positive = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0
function clean(value: unknown): string {
  check(typeof value === 'string' && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value))
  const text = value.trim().normalize('NFC').replace(/\s+/gu,' ')
  check([...text].length <= 100 && /[^\s\p{M}]/u.test(nameKey(text)))
  return text
}
function names(input: CatalogName): CatalogName {
  fields(input,['nameAr','nameEn'])
  const nameAr = input.nameAr === null ? null : clean(input.nameAr)
  const nameEn = input.nameEn === null ? null : clean(input.nameEn)
  if (nameAr !== null) return {nameAr,nameEn}
  check(nameEn !== null)
  return {nameAr,nameEn}
}
function decode(row: Record<string,SQLOutputValue>): ExpenseCategory {
  const {id,name_ar:nameAr,name_en:nameEn,is_active:flag,created_at:createdAt} = row
  check(positive(id) && (flag === 0 || flag === 1) && typeof createdAt === 'string' &&
    createdAt.length > 0 && (nameEn === null || (typeof nameEn === 'string' && nameEn.trim())) &&
    (nameAr === null || (typeof nameAr === 'string' && nameAr.trim())), 'FAILED')
  const base = {id,active:flag === 1,createdAt}
  if (nameAr !== null) return {...base,nameAr,nameEn}
  check(nameEn !== null,'FAILED')
  return {...base,nameAr,nameEn}
}

function businessDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000-')) return false
  const day = new Date(value+'T00:00:00Z')
  return Number.isFinite(day.valueOf()) && day.toISOString().slice(0,10) === value
}

function expenseText(value: unknown, max: number): string {
  check(typeof value === 'string' && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value))
  const text = value.trim()
  check(text.length <= 2*max && [...text].length <= max && /[^\s\p{M}ـ]/u.test(text))
  return text
}

function expenseDraft(input: ExpenseDraft): ExpenseDraft {
  fields(input,['categoryId','expenseDate','amountMinor','method','description','reference'])
  const {categoryId,expenseDate,amountMinor,method,description,reference} = input
  check(positive(categoryId))
  check(businessDate(expenseDate),'INVALID_DATE')
  check(positive(amountMinor),'INVALID_AMOUNT')
  check(method === 'cash' || method === 'card' || method === 'transfer' || method === 'wallet','INVALID_METHOD')
  return {categoryId,expenseDate,amountMinor,method,description:expenseText(description,500),
    reference:reference === null ? null : expenseText(reference,100)}
}

export function createExpenseRepository(db:DatabaseSync, permissions:Pick<PermissionService,'requirePermission'>) {
  function transact<T>(count:number, write:boolean, run:(actorId:number)=>T):ExpenseResult<T> {
    function authorize() {
      try { return permissions.requirePermission('expenses.manage') }
      catch { throw new ExpenseFailure('FORBIDDEN') }
    }
    try {
      const actor = authorize()
      check(actor && positive(actor.id) && (actor.role === 'admin' || actor.role === 'manager'),'FORBIDDEN')
      const {id,role} = actor
      check(!db.isTransaction,'BUSY')
      const staff = db.prepare(`SELECT 1 FROM users u JOIN roles r ON r.id=u.role_id
        WHERE u.id=? AND r.code=? AND u.is_active=1 AND u.must_change_password=0`)
      function verify() {
        check(authorize() === actor && actor.id === id && actor.role === role && staff.get(id,role),'FORBIDDEN')
      }
      db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN')
      let result:ExpenseResult<T>
      try {
        verify()
        check(count === 1)
        result = {ok:true,data:run(id)}
        if (write) verify()
        db.exec('COMMIT')
      } catch (error) {
        if (!(error instanceof ExpenseFailure)) throw error
        result = {ok:false,code:error.code}
      } finally {
        if (db.isTransaction) {
          try { db.exec('ROLLBACK') } catch (error) { db.close(); throw error }
        }
      }
      if (!write) verify()
      return result
    } catch (error) {
      if (error instanceof ExpenseFailure) return {ok:false,code:error.code}
      if (error instanceof Error && 'errcode' in error && typeof error.errcode === 'number') {
        if ([5,6].includes(error.errcode & 255)) return {ok:false,code:'BUSY'}
        if (error.errcode === 2067 && /expense_categories\.name_(ar|en)/.test(error.message))
          return {ok:false,code:'DUPLICATE_CATEGORY'}
      }
      return {ok:false,code:'FAILED'}
    }
  }

  function get(id:number) {
    check(positive(id))
    const row = db.prepare('SELECT * FROM expense_categories WHERE id=?').get(id)
    check(row,'NOT_FOUND')
    return decode(row)
  }
  function current(expected:ExpenseCategory) {
    fields(expected,['id','nameAr','nameEn','active','createdAt'])
    const row = get(expected.id)
    check(row.nameAr === expected.nameAr && row.nameEn === expected.nameEn &&
      row.active === expected.active && row.createdAt === expected.createdAt,'STALE_RECORD')
    return row
  }
  // Serialize normalized comparisons, including inactive labels, with the write.
  function available(next:CatalogName, exceptId=0) {
    for (const row of db.prepare('SELECT * FROM expense_categories WHERE id<>?').iterate(exceptId)) {
      const other = decode(row)
      for (const lang of ['nameAr','nameEn'] as const) {
        const a=next[lang], b=other[lang]
        check(a === null || b === null || nameKey(a) !== nameKey(b),'DUPLICATE_CATEGORY')
      }
    }
  }
  function listCategories(filter:ExpenseCategoryFilter={}) {
    return transact(Math.max(1,arguments.length),false,()=>{
      fields(filter,['search','status'],true)
      const {search,status='active'} = Object.assign(Object.create(null) as ExpenseCategoryFilter,filter)
      check(status === 'active' || status === 'inactive' || status === 'all')
      const key = search === undefined ? '' : nameKey(clean(search))
      const rows = db.prepare('SELECT * FROM expense_categories ORDER BY id').all().map(decode)
      return rows.filter(c => (status === 'all' || c.active === (status === 'active')) &&
        (!key || [c.nameAr,c.nameEn].some(label=>label !== null && nameKey(label).includes(key))))
    })
  }
  function getCategory(id:number) {
    return transact(arguments.length,false,()=>get(id))
  }
  function createCategory(input:CatalogName) {
    return transact(arguments.length,true,()=>{
      const next=names(input)
      available(next)
      const id=db.prepare('INSERT INTO expense_categories(name_ar,name_en) VALUES(?,?) RETURNING id')
        .get(next.nameAr,next.nameEn)?.id
      check(positive(id),'FAILED')
      const saved=get(id)
      check(saved.active && saved.nameAr === next.nameAr && saved.nameEn === next.nameEn,'FAILED')
      return saved
    })
  }
  function renameCategory(input:RenameExpenseCategory) {
    return transact(arguments.length,true,()=>{
      fields(input,['expected','names'])
      const row=current(input.expected), next=names(input.names)
      available(next,row.id)
      const result=db.prepare('UPDATE expense_categories SET name_ar=?,name_en=? WHERE id=?')
        .run(next.nameAr,next.nameEn,row.id)
      check(result.changes === 1,'FAILED')
      const saved=get(row.id)
      check(saved.nameAr === next.nameAr && saved.nameEn === next.nameEn &&
        saved.active === row.active && saved.createdAt === row.createdAt,'FAILED')
      return saved
    })
  }
  function setCategoryActive(input:SetExpenseCategoryActive) {
    return transact(arguments.length,true,()=>{
      fields(input,['expected','active'])
      check(typeof input.active === 'boolean')
      const row=current(input.expected)
      if (row.active === input.active) return row
      const result=db.prepare('UPDATE expense_categories SET is_active=? WHERE id=?')
        .run(Number(input.active),row.id)
      check(result.changes === 1,'FAILED')
      const saved=get(row.id)
      check(saved.active === input.active && saved.createdAt === row.createdAt &&
        saved.nameAr === row.nameAr && saved.nameEn === row.nameEn,'FAILED')
      return saved
    })
  }
  function record(input: ExpenseDraft): ExpenseResult<Expense> {
    return transact(arguments.length,true,actorId=>{
      const draft = expenseDraft(input)
      const {categoryId,expenseDate,amountMinor,method,description,reference} = draft
      // Recheck the selected category after BEGIN IMMEDIATE, even for old drafts.
      const category = get(categoryId)
      check(category.active,'INACTIVE')
      const inserted = db.prepare(`INSERT INTO expenses
        (category_id,user_id,expense_date,amount_minor,method,description,reference)
        VALUES(?,?,?,?,?,?,?) RETURNING id,created_at`)
        .get(categoryId,actorId,expenseDate,amountMinor,method,description,reference)
      check(inserted && positive(inserted.id) && typeof inserted.created_at === 'string','FAILED')

      // RETURNING runs before AFTER triggers. Verify the stored entry as well.
      const row = db.prepare(`SELECT e.*,u.display_name FROM expenses e
        JOIN users u ON u.id=e.user_id WHERE e.id=?`).get(inserted.id)
      check(row && row.category_id === categoryId && row.user_id === actorId &&
        row.expense_date === expenseDate && row.amount_minor === amountMinor && row.method === method &&
        row.description === description && row.reference === reference && row.created_at === inserted.created_at &&
        row.voided_by === null && row.voided_at === null && row.void_reason === null &&
        typeof row.display_name === 'string' && row.display_name.trim(),'FAILED')
      return {...draft,id:inserted.id,category,createdAt:inserted.created_at,
        recordedBy:{id:actorId,displayName:row.display_name},voidInfo:null}
    })
  }
  return Object.freeze({listCategories,getCategory,createCategory,renameCategory,setCategoryActive,record})
}
