import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { isProxy } from 'node:util/types'
import type { PermissionService } from '../services/permissionService'
import type { CatalogName } from '../../shared/catalog'
import type { ExpenseSummary, ExpenseFilters, ExpenseTotals, ExpenseEmployee, ExpenseMethod,
  ExpensePage, ExpenseQuery, Expense, ExpenseDraft, ExpenseCategory, ExpenseCategoryFilter, ExpenseError, ExpenseResult,
  RecordExpenseInput, VoidExpenseInput, RenameExpenseCategory, SetExpenseCategoryActive } from '../../shared/expenses'
import { parseUnitQuantity, isUnitPrecision } from '../../shared/unitQuantity.ts'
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

function expenseText(value: unknown, max: number, code: ExpenseError = 'INVALID_INPUT'): string {
  check(typeof value === 'string' && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value),code)
  const text = value.trim()
  check(text.length <= 2*max && [...text].length <= max && /[^\s\p{M}ـ]/u.test(text),code)
  return text
}

function expenseDraft(db:DatabaseSync,input:RecordExpenseInput): ExpenseDraft {
  check(input && typeof input==='object' && !isProxy(input))
  const decimal=Object.hasOwn(input,'amount')
  fields(input,['categoryId','expenseDate',decimal?'amount':'amountMinor','method','description','reference'])
  const {categoryId,expenseDate,method,description,reference} = input
  let amountMinor: number | null
  if (decimal) {
    const precision=db.prepare("SELECT value FROM settings WHERE key='currency.decimal_places'").get()?.value
    check(typeof precision==='string' && /^[0-3]$/.test(precision),'FAILED')
    const places=Number(precision)
    check(isUnitPrecision(places),'FAILED')
    check('amount' in input && typeof input.amount==='string','INVALID_AMOUNT')
    amountMinor=parseUnitQuantity(input.amount,places)
  } else {
    check('amountMinor' in input)
    amountMinor=input.amountMinor
  }
  check(positive(categoryId))
  check(businessDate(expenseDate),'INVALID_DATE')
  check(positive(amountMinor),'INVALID_AMOUNT')
  check(method === 'cash' || method === 'card' || method === 'transfer' || method === 'wallet','INVALID_METHOD')
  return {categoryId,expenseDate,amountMinor,method,description:expenseText(description,500),
    reference:reference === null ? null : expenseText(reference,100)}
}

const expenseSelect = `SELECT e.*, c.id AS joined_category, c.name_ar, c.name_en,
    c.is_active, c.created_at AS category_created, u.display_name AS author,
    v.display_name AS void_author
  FROM expenses e
  LEFT JOIN expense_categories c ON c.id=e.category_id
  LEFT JOIN users u ON u.id=e.user_id
  LEFT JOIN users v ON v.id=e.voided_by`

function timestamp(value:unknown):value is string {
  return typeof value === 'string' && businessDate(value.slice(0,10)) &&
    /^ (?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(value.slice(10))
}
function storedLabel(value:unknown):value is string {
  return typeof value === 'string' && !!value.trim() && !/[\p{Cc}\p{Cs}]/u.test(value)
}
function decodeExpense(row:Record<string,SQLOutputValue>):Expense {
  const {id,category_id:categoryId,expense_date:expenseDate,amount_minor:amountMinor,
    method,description,reference,user_id:userId,author,created_at:createdAt,
    voided_at:at,voided_by:by,void_author:voidName,void_reason:reason} = row
  check(positive(id) && positive(categoryId) && row.joined_category === categoryId &&
    businessDate(expenseDate) && timestamp(createdAt) && positive(amountMinor) &&
    (method==='cash' || method==='card' || method==='transfer' || method==='wallet') &&
    storedLabel(description) && (reference===null || storedLabel(reference)) &&
    positive(userId) && storedLabel(author),'FAILED')
  const category=decode({id:categoryId,name_ar:row.name_ar,name_en:row.name_en,
    is_active:row.is_active,created_at:row.category_created})
  let voidInfo:Expense['voidInfo']=null
  if (at!==null || by!==null || reason!==null) {
    check(timestamp(at) && positive(by) && storedLabel(voidName) && storedLabel(reason),'FAILED')
    voidInfo={at,reason,by:{id:by,displayName:voidName}}
  }
  return {id,categoryId,category,expenseDate,amountMinor,method,description,reference,
    recordedBy:{id:userId,displayName:author},createdAt,voidInfo}
}

const registered = new WeakSet<DatabaseSync>()
function searchKey(text:string) {
  return nameKey(text).replace(/[٠-٩۰-۹]/g,d=>String(d.charCodeAt(0)&15))
}
const filterKeys=['search','categoryId','employeeId','method','from','to']
function expenseConditions(db:DatabaseSync,filter:ExpenseFilters) {
  const {search,categoryId,employeeId,method,from,to}=filter
  check((from===undefined || businessDate(from)) && (to===undefined || businessDate(to)) &&
    (!from || !to || from<=to),'INVALID_DATE')
  check(method===undefined || method==='cash' || method==='card' || method==='transfer' || method==='wallet','INVALID_METHOD')
  check((categoryId===undefined || positive(categoryId)) && (employeeId===undefined || positive(employeeId)))
  const key=search===undefined ? '' : searchKey(expenseText(search,120))
  const where:string[]=[],args:(number|string)[]=[]
  if (categoryId) {where.push('e.category_id=?');args.push(categoryId)}
  if (employeeId) {where.push('e.user_id=?');args.push(employeeId)}
  if (method) {where.push('e.method=?');args.push(method)}
  if (from) {where.push('e.expense_date>=?');args.push(from)}
  if (to) {where.push('e.expense_date<=?');args.push(to)}
  if (key) {
    if (!registered.has(db)) {
      db.function('expense_search',{directOnly:true,deterministic:true},
        v=>typeof v==='string'?searchKey(v):'')
      registered.add(db)
    }
    const columns=['e.description','e.reference','c.name_ar','c.name_en','u.display_name',
      'v.display_name','e.void_reason']
    where.push('('+columns.map(c=>'instr(expense_search('+c+'),?)>0').join(' OR ')+')')
    args.push(...columns.map(()=>key))
  }
  return {where,args,key}
}

function readHistory(db:DatabaseSync,input:ExpenseQuery):ExpensePage {
  fields(input,[...filterKeys,'status','order','limit','cursor'],true)
  const {search,categoryId,employeeId,method,from,to,status='posted',order='desc',limit=25,cursor} =
    Object.assign(Object.create(null) as ExpenseQuery,input)
  check(positive(limit) && limit<=100 && (order==='asc' || order==='desc'))
  check(status==='posted' || status==='active' || status==='voided' || status==='all')
  const {where,args,key}=expenseConditions(db,{search,categoryId,employeeId,method,from,to})
  const state=status==='active'?'posted':status
  const scope=JSON.stringify(['expenses',key,categoryId,employeeId,method,from,to,state,order])
  // Freeze the upper ID on page one so newly backdated expenses cannot slip into a later page.
  let maxId:number
  if (cursor!==undefined) {
    fields(cursor,['date','id','maxId','scope'])
    check(cursor.scope===scope && positive(cursor.id) && positive(cursor.maxId) && cursor.id<=cursor.maxId &&
      businessDate(cursor.date) && (!from || cursor.date>=from) && (!to || cursor.date<=to))
    maxId=cursor.maxId
    where.push('(e.expense_date,e.id) '+(order==='desc'?'<':'>')+' (?,?)')
    args.push(cursor.date,cursor.id)
  } else {
    const high=db.prepare('SELECT max(id) AS id FROM expenses').get()?.id
    if (high===null) return {items:[],more:false,nextCursor:null}
    check(positive(high),'FAILED')
    maxId=high
  }
  where.push('e.id<=?')
  args.push(maxId)
  if (state!=='all') where.push(state==='posted'?'e.voided_at IS NULL':'e.voided_at IS NOT NULL')
  const direction=order==='desc'?'DESC':'ASC'
  const sql=expenseSelect+' WHERE '+where.join(' AND ')+
    ' ORDER BY e.expense_date '+direction+',e.id '+direction+' LIMIT ?'
  const rows=db.prepare(sql).all(...args,limit+1)
  const more=rows.length>limit
  const items=rows.slice(0,limit).map(decodeExpense)
  const last=items[items.length-1]
  return {items,more,nextCursor:more?{date:last.expenseDate,id:last.id,maxId,scope}:null}
}

function readSummary(db:DatabaseSync,input:ExpenseFilters):ExpenseSummary {
  fields(input,filterKeys,true)
  const filter=Object.assign(Object.create(null) as ExpenseFilters,input)
  const {where,args}=expenseConditions(db,filter)
  const sql=expenseSelect+' WHERE '+['e.voided_at IS NULL',...where].join(' AND ')
  const days=new Map<string,ExpenseTotals & {date:string}>()
  const months=new Map<string,ExpenseTotals & {month:string}>()
  const categories=new Map<number,ExpenseTotals & {category:ExpenseCategory}>()
  const employees=new Map<number,ExpenseTotals & {employee:ExpenseEmployee}>()
  const methods=new Map<string,ExpenseTotals & {method:ExpenseMethod}>()
  // Only these filters have equivalents in the independent daily view.
  const reconcileView=filter.employeeId===undefined && filter.search===undefined
  const daily=new Map<string,number>()
  let count=0, total=0n

  function add<K,T extends object>(map:Map<K,T & ExpenseTotals>,key:K,label:T,value:number) {
    const group=map.get(key) ?? {...label,count:0,totalMinor:0}
    group.count++
    group.totalMinor+=value
    map.set(key,group)
  }
  for (const row of db.prepare(sql).iterate(...args)) {
    const e=decodeExpense(row)
    check(e.voidInfo===null,'FAILED')
    const {expenseDate:date,amountMinor:value,category,recordedBy:employee,method}=e
    const month=date.slice(0,7)
    total+=BigInt(value)
    // All values are positive, so each subgroup fits if the running total fits.
    check(total<=BigInt(Number.MAX_SAFE_INTEGER),'AMOUNT_OVERFLOW')
    count++
    add(days,date,{date},value)
    add(months,month,{month},value)
    add(categories,category.id,{category},value)
    add(employees,employee.id,{employee},value)
    add(methods,method,{method},value)
    if (reconcileView) {
      const key=date+'/'+category.id+'/'+method
      daily.set(key,(daily.get(key)??0)+value)
    }
  }

  if (reconcileView) {
    const query='SELECT * FROM expense_daily_totals e'+(where.length?' WHERE '+where.join(' AND '):'')
    for (const row of db.prepare(query).iterate(...args)) {
      const key=row.expense_date+'/'+row.category_id+'/'+row.method
      check(positive(row.total_minor) && daily.get(key)===row.total_minor,'FAILED')
      daily.delete(key)
    }
    check(!daily.size,'FAILED')
  }

  function verified<K extends string|number,T extends ExpenseTotals>(groups:Map<K,T>):T[] {
    let n=0,sum=0n
    for (const g of groups.values()) {
      check(positive(g.count) && positive(g.totalMinor),'FAILED')
      n+=g.count
      sum+=BigInt(g.totalMinor)
    }
    check(n===count && sum===total,'FAILED')
    return [...groups.keys()].sort((a,b)=>a<b?-1:a>b?1:0).map(k=>groups.get(k)!)
  }
  return {count,totalMinor:Number(total),byDay:verified(days),byMonth:verified(months),
    byEmployee:verified(employees),byCategory:verified(categories),byMethod:verified(methods)}
}

export function createExpenseRepository(db:DatabaseSync, permissions:Pick<PermissionService,'requirePermission'>) {
  function transact<T>(count:number, write:boolean, run:(actorId:number)=>T,
    access:'manage'|'financial'|'void'='manage'):ExpenseResult<T> {
    function authorize() {
      try {
        const actor=permissions.requirePermission('expenses.manage')
        if (access!=='manage') check(permissions.requirePermission('expenses.financial')===actor,'FORBIDDEN')
        if (access==='void') check(permissions.requirePermission('expenses.void')===actor,'FORBIDDEN')
        return actor
      }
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

  function readCategory(id:number) {
    check(positive(id))
    const row = db.prepare('SELECT * FROM expense_categories WHERE id=?').get(id)
    check(row,'NOT_FOUND')
    return decode(row)
  }
  function current(expected:ExpenseCategory) {
    fields(expected,['id','nameAr','nameEn','active','createdAt'])
    const row = readCategory(expected.id)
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
    return transact(arguments.length,false,()=>readCategory(id))
  }
  function createCategory(input:CatalogName) {
    return transact(arguments.length,true,()=>{
      const next=names(input)
      available(next)
      const id=db.prepare('INSERT INTO expense_categories(name_ar,name_en) VALUES(?,?) RETURNING id')
        .get(next.nameAr,next.nameEn)?.id
      check(positive(id),'FAILED')
      const saved=readCategory(id)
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
      const saved=readCategory(row.id)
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
      const saved=readCategory(row.id)
      check(saved.active === input.active && saved.createdAt === row.createdAt &&
        saved.nameAr === row.nameAr && saved.nameEn === row.nameEn,'FAILED')
      return saved
    })
  }
  function record(input: RecordExpenseInput): ExpenseResult<Expense> {
    return transact(arguments.length,true,actorId=>{
      const draft = expenseDraft(db,input)
      const {categoryId,expenseDate,amountMinor,method,description,reference} = draft
      // Recheck the selected category after BEGIN IMMEDIATE, even for old drafts.
      const category = readCategory(categoryId)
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
  function readExpense(id:number):Expense {
    check(positive(id))
    const row=db.prepare(expenseSelect+' WHERE e.id=?').get(id)
    check(row,'NOT_FOUND')
    return decodeExpense(row)
  }
  function get(id:number):ExpenseResult<Expense> {
    return transact(arguments.length,false,()=>readExpense(id),'financial')
  }

  // The daily totals view excludes voids. Reconcile the affected group using
  // exact integers, even when its original total exceeds JS safe precision.
  function postedTotal(expense:Expense):bigint {
    const amounts=db.prepare(`SELECT amount_minor FROM expenses
      WHERE category_id=? AND expense_date=? AND method=? AND voided_at IS NULL`)
    let total=0n
    for (const row of amounts.iterate(expense.categoryId,expense.expenseDate,expense.method)) {
      check(positive(row.amount_minor),'FAILED')
      total+=BigInt(row.amount_minor)
    }
    return total
  }
  function voidExpense(input:VoidExpenseInput):ExpenseResult<Expense> {
    return transact(arguments.length,true,actorId=>{
      fields(input,['id','reason'])
      const reason=expenseText(input.reason,500,'INVALID_REASON')
      const original=readExpense(input.id)
      check(original.voidInfo === null,'ALREADY_VOIDED')
      const expectedTotal=postedTotal(original)-BigInt(original.amountMinor)

      // BEGIN IMMEDIATE protects the first read. Never replace an earlier void
      // or accept a caller-provided timestamp or employee identity.
      const update=db.prepare(`UPDATE expenses
        SET voided_by=?, voided_at=CURRENT_TIMESTAMP, void_reason=?
        WHERE id=? AND voided_at IS NULL RETURNING voided_at`)
        .get(actorId,reason,original.id)
      check(update && timestamp(update.voided_at),'FAILED')
      const saved=readExpense(original.id)
      check(saved.voidInfo && saved.voidInfo.by.id===actorId &&
        saved.voidInfo.at===update.voided_at && saved.voidInfo.reason===reason &&
        isDeepStrictEqual({...saved,voidInfo:null},original) &&
        postedTotal(original)===expectedTotal,'FAILED')
      return saved
    },'void')
  }
  function history(filter:ExpenseQuery={}):ExpenseResult<ExpensePage> {
    return transact(Math.max(1,arguments.length),false,()=>readHistory(db,filter),'financial')
  }
  function summarize(filter:ExpenseFilters={}):ExpenseResult<ExpenseSummary> {
    return transact(Math.max(1,arguments.length),false,()=>readSummary(db,filter),'financial')
  }
  return Object.freeze({listCategories,getCategory,createCategory,renameCategory,setCategoryActive,record,get,history,voidExpense,summarize})
}
