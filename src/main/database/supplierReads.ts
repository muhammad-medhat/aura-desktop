import { readBalance, readPurchases } from './supplierFinance.ts'
import type { SupplierBalance, SupplierHistoryFilter, SupplierPurchase } from '../../shared/suppliers'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { isProxy } from 'node:util/types'
import type { Page } from '../../shared/catalog'
import type { Supplier, SupplierFilter, SupplierLookup, SupplierMatch, SupplierResult } from '../../shared/suppliers'
import type { PermissionService } from '../services/permissionService'
import { nameKey, phoneFragment } from './contactSearch.ts'
import { normalizeSupplierPhone } from './supplierPhone.ts'

type Row = Record<string,SQLOutputValue>
const registered = new WeakSet<DatabaseSync>()
const profile = 'id,name,phone,address,notes,is_active,created_at'
const picker = 'id,name,substr(phone,-4) AS last4'

function parseFilter(input:SupplierFilter, purchase:boolean) {
  if (!input || typeof input!=='object' || isProxy(input) || Array.isArray(input)) return null
  const proto = Object.getPrototypeOf(input)
  if (proto!==Object.prototype && proto!==null) return null
  const allowed = purchase ? ['search','limit','offset'] : ['search','limit','offset','active']
  for (const key of Reflect.ownKeys(input)) {
    const d = Object.getOwnPropertyDescriptor(input,key)
    if (typeof key!=='string' || !allowed.includes(key) || !d?.enumerable || !('value' in d)) return null
  }
  const {search='',limit=25,offset=0,active} = Object.assign(Object.create(null) as SupplierFilter,input)
  if (typeof search!=='string' || search.length>200 || [...search].length>100 ||
      /[\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]/u.test(search) ||
      !Number.isSafeInteger(limit) || limit<1 || limit>100 ||
      !Number.isSafeInteger(offset) || offset<0 ||
      (active!==undefined && typeof active!=='boolean')) return null
  const key = nameKey(search)
  if ((purchase || search.trim()) && !/[^\s\p{C}\p{M}]/u.test(key)) return null
  return {key, phone:phoneFragment(search.trim()), limit, offset, active:purchase ? true : active}
}

function identity({id,name}:Row) {
  if (typeof id!=='number' || !Number.isSafeInteger(id) || id<1 ||
      typeof name!=='string' || !name.trim()) throw Error('Invalid supplier')
  return {id,name}
}
function detail(row:Row):Supplier {
  const {phone,address,notes,is_active,created_at} = row
  if ((is_active!==0 && is_active!==1) || typeof created_at!=='string' ||
      (address!==null && typeof address!=='string') || (notes!==null && typeof notes!=='string') ||
      (phone!==null && (typeof phone!=='string' || normalizeSupplierPhone(phone)!==phone))) {
    throw Error('Invalid supplier profile')
  }
  return {...identity(row),phone,address,notes,active:is_active===1,createdAt:created_at}
}
function match(row:Row):SupplierMatch {
  const phoneLast4 = row.last4
  if (phoneLast4!==null && (typeof phoneLast4!=='string' || !/^[0-9]{4}$/.test(phoneLast4))) {
    throw Error('Invalid supplier phone suffix')
  }
  return {...identity(row),phoneLast4}
}

export function createSupplierReads(db:DatabaseSync,permissions:Pick<PermissionService, 'requirePermission'>) {
  function read<T>(purchase:boolean,run:()=>SupplierResult<T>,financial=false):SupplierResult<T> {
    function authorize() {
      try {
        const actor=permissions.requirePermission('suppliers.manage')
        if (financial && permissions.requirePermission('suppliers.balances')!==actor) return null
        if (purchase && permissions.requirePermission('purchases.manage')!==actor) return null
        return actor
      } catch { return null }
    }
    const actor=authorize()
    if (!actor || !Number.isSafeInteger(actor.id) || actor.id<1 ||
        (actor.role!=='admin' && actor.role!=='manager')) return {ok:false,code:'FORBIDDEN'}
    const {id,role}=actor
    try {
      if (db.isTransaction) return {ok:false,code:'BUSY'}
      const staff=db.prepare(`SELECT 1 FROM users u JOIN roles r ON r.id=u.role_id
        WHERE u.id=? AND u.is_active=1 AND u.must_change_password=0 AND r.code=?`)
      if (!staff.get(id,role)) return {ok:false,code:'FORBIDDEN'}
      const result=run()
      if (authorize()!==actor || actor.id!==id || actor.role!==role || !staff.get(id,role)) {
        return {ok:false,code:'FORBIDDEN'}
      }
      return result
    } catch (e) {
      if (e instanceof Error && 'errcode' in e && typeof e.errcode==='number' &&
          [5,6].includes(e.errcode & 255)) return {ok:false,code:'BUSY'}
      return {ok:false,code:'FAILED'}
    }
  }

  function page<T>(filter:SupplierFilter,purchase:boolean,decode:(row:Row)=>T):SupplierResult<Page<T>> {
    const parsed=parseFilter(filter,purchase)
    if (!parsed) return {ok:false,code:'INVALID_INPUT'}
    const {key,phone,active,limit,offset}=parsed
    if (!registered.has(db)) {
      db.function('aura_supplier_name',{deterministic:true,directOnly:true},value=>{
        if (typeof value!=='string') throw Error('Invalid supplier name')
        return nameKey(value)
      })
      registered.add(db)
    }
    const clauses:string[]=[]
    const args:(string|number)[]=[]
    if (active!==undefined) {
      clauses.push('is_active=?')
      args.push(Number(active))
    }
    if (key) {
      const byName='instr(aura_supplier_name(name),?)>0'
      args.push(key)
      if (phone) {
        // Purchase lookup may match an exact number or the displayed suffix only.
        const byPhone=!purchase ? 'instr(phone,?)>0' :
          phone.length<=4 ? 'instr(substr(phone,-4),?)>0' : 'phone=?'
        clauses.push('('+byName+' OR '+byPhone+')')
        args.push(phone)
      } else clauses.push(byName)
    }
    const where=clauses.length?' WHERE '+clauses.join(' AND '):''
    const rows=db.prepare('SELECT '+(purchase?picker:profile)+' FROM suppliers'+where+
      ' ORDER BY aura_supplier_name(name),id LIMIT ? OFFSET ?').all(...args,limit+1,offset)
    return {ok:true,data:{items:rows.slice(0,limit).map(decode),more:rows.length>limit}}
  }

  function getSupplier(id:number):SupplierResult<Supplier> {
    return read<Supplier>(false,()=>{
      if (arguments.length!==1 || !Number.isSafeInteger(id) || id<1) return {ok:false,code:'INVALID_INPUT'}
      const row=db.prepare('SELECT '+profile+' FROM suppliers WHERE id=?').get(id)
      return row ? {ok:true,data:detail(row)} : {ok:false,code:'NOT_FOUND'}
    })
  }
  function listSuppliers(filter:SupplierFilter={}):SupplierResult<Page<Supplier>> {
    return read<Page<Supplier>>(false,()=>arguments.length>1 ? {ok:false,code:'INVALID_INPUT'} :
      page(filter,false,detail))
  }
  function lookupSuppliers(filter:SupplierLookup):SupplierResult<Page<SupplierMatch>> {
    return read<Page<SupplierMatch>>(true,()=>arguments.length!==1 ? {ok:false,code:'INVALID_INPUT'} :
      page(filter,true,match))
  }
  function getSupplierBalance(id:number):SupplierResult<SupplierBalance> {
    return read<SupplierBalance>(false,()=>arguments.length===1 ? readBalance(db,id) :
      {ok:false,code:'INVALID_INPUT'},true)
  }
  function getSupplierPurchases(input:SupplierHistoryFilter):SupplierResult<Page<SupplierPurchase>> {
    return read<Page<SupplierPurchase>>(true,()=>arguments.length===1 ? readPurchases(db,input) :
      {ok:false,code:'INVALID_INPUT'},true)
  }
  return {getSupplier,listSuppliers,lookupSuppliers,getSupplierBalance,getSupplierPurchases}
}
