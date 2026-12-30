import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { isProxy } from 'node:util/types'
import type { Page } from '../../shared/catalog'
import type {
  Customer, CustomerFilter, CustomerLookup, CustomerMatch, CustomerResult
} from '../../shared/customers'

type Row = Record<string, SQLOutputValue>
const registered = new WeakSet<DatabaseSync>()
const profile = 'id,name,phone,address,notes,is_active,created_at'
const checkout = 'id,name,substr(phone,-4) AS last4'

function nameKey(value: string): string {
  return value.normalize('NFC').replace(/[ـ\u064b-\u0652]/gu, '')
    .trim().replace(/\s+/gu, ' ').toLowerCase()
}

function phoneFragment(text: string): string {
  const ascii = text.replace(/[٠-٩۰-۹]/g, d => String(d.charCodeAt(0) & 15))
  if (!/^\+?[0-9]+(?:[ -][0-9]+)*$/.test(ascii)) return ''
  const digits = ascii.replace(/[ -]/g, '')
  return digits.replace(/^00(?=[1-9])/, '+')
}

function validFilter(input: CustomerFilter, limited: boolean): boolean {
  if (!input || typeof input !== 'object' || isProxy(input) || Array.isArray(input)) return false
  const proto = Object.getPrototypeOf(input)
  if (proto !== Object.prototype && proto !== null) return false
  const allowed = limited ? ['search','limit','offset'] : ['search','limit','offset','active']
  for (const key of Reflect.ownKeys(input)) {
    const d = Object.getOwnPropertyDescriptor(input,key)
    if (typeof key !== 'string' || !allowed.includes(key) || !d?.enumerable || !('value' in d)) return false
  }
  return !limited || Object.hasOwn(input,'search')
}

function identity(row: Row) {
  const { id,name } = row
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 || typeof name !== 'string') {
    throw Error('Invalid customer identity')
  }
  return { id,name }
}

function nullable(value: SQLOutputValue): string | null {
  if (value !== null && typeof value !== 'string') throw Error('Invalid customer field')
  return value
}

function detail(row: Row): Customer {
  const { phone,address,notes,is_active,created_at } = row
  if ((is_active !== 0 && is_active !== 1) || typeof created_at !== 'string') throw Error('Invalid customer')
  return { ...identity(row), phone:nullable(phone), address:nullable(address), notes:nullable(notes),
    active:is_active === 1, createdAt:created_at }
}

function match(row: Row): CustomerMatch {
  const phoneLast4 = nullable(row.last4)
  if (phoneLast4 !== null && !/^[0-9]{4}$/.test(phoneLast4)) throw Error('Invalid phone suffix')
  return { ...identity(row), phoneLast4 }
}

function read<T>(work: () => CustomerResult<T>): CustomerResult<T> {
  try { return work() } catch (error) {
    if (error instanceof Error && 'errcode' in error && typeof error.errcode === 'number' &&
        [5,6].includes(error.errcode & 255)) return { ok:false, code:'BUSY' }
    return { ok:false, code:'FAILED' }
  }
}

export function createCustomerReads(db: DatabaseSync) {
  function page<T>(input: CustomerFilter, limited: boolean, decode: (row: Row) => T): CustomerResult<Page<T>> {
    return read<Page<T>>(() => {
      if (!validFilter(input,limited)) return { ok:false, code:'INVALID_INPUT' }
      const { search = '', limit = 25, offset = 0, active } = input
      if (typeof search !== 'string' || search.length > 300 || Array.from(search).length > 150 ||
          /[\p{Cc}\p{Cs}\u202a-\u202e\u2066-\u2069]/u.test(search) ||
          !Number.isSafeInteger(limit) || limit < 1 || limit > 100 ||
          !Number.isSafeInteger(offset) || offset < 0 ||
          (active !== undefined && typeof active !== 'boolean')) return { ok:false, code:'INVALID_INPUT' }
      const key = nameKey(search)
      if ((limited || search.trim()) && !/[^\s\p{C}\p{M}]/u.test(key)) return { ok:false, code:'INVALID_INPUT' }
      if (!registered.has(db)) {
        db.function('aura_customer_name', { deterministic:true, directOnly:true }, value => {
          if (typeof value !== 'string') throw Error('Invalid name')
          return nameKey(value)
        })
        registered.add(db)
      }
      const conditions: string[] = []
      const params: (number|string)[] = []
      if (limited || active !== undefined) {
        conditions.push('is_active=?')
        params.push(limited || active ? 1 : 0)
      }
      if (key) {
        const phone = phoneFragment(search.trim())
        // Checkout may match a complete number or search within the already
        // visible suffix. Hidden digits must not be searchable by prefix.
        const phoneTest = !limited ? 'instr(phone,?)>0'
          : phone.length <= 4 ? 'instr(substr(phone,-4),?)>0' : 'phone=?'
        conditions.push(phone ? '(instr(aura_customer_name(name),?)>0 OR ' + phoneTest + ')'
          : 'instr(aura_customer_name(name),?)>0')
        params.push(key)
        if (phone) params.push(phone)
      }
      const where = conditions.length ? ' WHERE ' + conditions.join(' AND ') : ''
      const rows = db.prepare('SELECT ' + (limited ? checkout : profile) + ' FROM customers' + where +
        ' ORDER BY aura_customer_name(name),id LIMIT ? OFFSET ?').all(...params,limit+1,offset)
      return { ok:true, data:{ items:rows.slice(0,limit).map(decode), more:rows.length > limit } }
    })
  }

  function getCustomer(id: number): CustomerResult<Customer> {
    return read<Customer>(() => {
      if (!Number.isSafeInteger(id) || id < 1) return { ok:false, code:'INVALID_INPUT' }
      const row = db.prepare('SELECT ' + profile + ' FROM customers WHERE id=?').get(id)
      return row ? { ok:true, data:detail(row) } : { ok:false, code:'NOT_FOUND' }
    })
  }
  return {
    getCustomer,
    listCustomers: (filter: CustomerFilter = {}) => page(filter,false,detail),
    lookupCustomers: (input: CustomerLookup) => page(input,true,match)
  }
}
