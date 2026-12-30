import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { isProxy } from 'node:util/types'
import type { Page } from '../../shared/catalog'
import type {
  Customer, CustomerBalance, CustomerHistoryFilter, CustomerInvoice, CustomerFilter, CustomerLookup, CustomerMatch, CustomerResult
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

function integer(value: unknown, min = 0): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min) {
    throw Error('Invalid financial value')
  }
  return value
}

function positiveId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function invoice(row: Row, customerId: number): CustomerInvoice {
  const { invoiceNo, customerName, createdAt } = row
  const id = integer(row.id,1)
  const soldMinor = integer(row.soldMinor)
  const returnedMinor = integer(row.returnedMinor)
  const receivedMinor = integer(row.receivedMinor)
  const refundedMinor = integer(row.refundedMinor)
  const netMinor = integer(row.netMinor)
  const paidMinor = integer(row.paidMinor)
  const balanceMinor = integer(row.balanceMinor,Number.MIN_SAFE_INTEGER)
  if (row.customerId !== customerId || typeof invoiceNo !== 'string' || !invoiceNo.trim() ||
      typeof customerName !== 'string' || !customerName.trim() || typeof createdAt !== 'string' ||
      soldMinor - returnedMinor !== netMinor || receivedMinor - refundedMinor !== paidMinor ||
      netMinor - paidMinor !== balanceMinor) throw Error('Inconsistent invoice')
  return { id, invoiceNo, customerId, customerName, createdAt, soldMinor, returnedMinor,
    receivedMinor, refundedMinor, netMinor, paidMinor, balanceMinor }
}

function historyFilter(input: CustomerHistoryFilter): boolean {
  if (!input || typeof input !== 'object' || isProxy(input) || Array.isArray(input)) return false
  const proto = Object.getPrototypeOf(input)
  if (proto !== Object.prototype && proto !== null) return false
  return Object.hasOwn(input,'customerId') && Reflect.ownKeys(input).every(key => {
    const d = Object.getOwnPropertyDescriptor(input,key)
    return typeof key === 'string' && ['customerId','beforeId','limit'].includes(key) &&
      d?.enumerable && 'value' in d
  })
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
  // Keep positive debt and pending refunds separate, including on archived accounts.
  function getCustomerBalance(customerId: number): CustomerResult<CustomerBalance> {
    return read<CustomerBalance>(() => {
      if (!positiveId(customerId)) return { ok:false, code:'INVALID_INPUT' }
      const row = db.prepare(`
        SELECT cb.balance_minor AS balanceMinor,
          coalesce(sum(max(b.balance_minor,0)),0) AS owedMinor,
          coalesce(sum(max(-b.balance_minor,0)),0) AS refundDueMinor,
          count(s.id) AS invoices, count(b.balance_minor) AS balances,
          min(b.net_minor) AS minNet, min(b.paid_minor) AS minPaid,
          max(b.net_minor) AS maxNet, max(b.paid_minor) AS maxPaid
        FROM customers c
        LEFT JOIN customer_balances cb ON cb.customer_id=c.id
        LEFT JOIN sales s ON s.customer_id=c.id
        LEFT JOIN sale_balances b ON b.sale_id=s.id AND b.customer_id=c.id
        WHERE c.id=? GROUP BY c.id,cb.balance_minor`).get(customerId)
      if (!row) return { ok:false, code:'NOT_FOUND' }
      const owedMinor = integer(row.owedMinor)
      const refundDueMinor = integer(row.refundDueMinor)
      const balanceMinor = integer(row.balanceMinor,Number.MIN_SAFE_INTEGER)
      if (row.invoices !== row.balances || owedMinor - refundDueMinor !== balanceMinor) {
        return { ok:false, code:'FAILED' }
      }
      if (row.invoices) {
        for (const value of [row.minNet,row.minPaid,row.maxNet,row.maxPaid]) integer(value)
      }
      return { ok:true, data:{ customerId, owedMinor, refundDueMinor, balanceMinor } }
    })
  }

  function getCustomerInvoices(input: CustomerHistoryFilter): CustomerResult<Page<CustomerInvoice>> {
    return read<Page<CustomerInvoice>>(() => {
      if (!historyFilter(input)) return { ok:false, code:'INVALID_INPUT' }
      const { customerId, beforeId, limit = 25 } = input
      if (!positiveId(customerId) || !positiveId(limit) || limit > 100 ||
          (beforeId !== undefined && !positiveId(beforeId))) return { ok:false, code:'INVALID_INPUT' }
      // Restrict the page first. Separate aggregates prevent split payments
      // from multiplying line amounts. One statement gives a consistent snapshot.
      const rows = db.prepare(`
        WITH page AS MATERIALIZED (
          SELECT id,invoice_no,customer_id,customer_name,created_at FROM sales
          WHERE customer_id=? AND (? IS NULL OR id < ?)
          ORDER BY id DESC LIMIT ?
        ), lines AS (
          SELECT i.sale_id,
            sum(CASE WHEN i.original_item_id IS NULL THEN i.total_minor ELSE 0 END) AS sold,
            sum(CASE WHEN i.original_item_id IS NOT NULL THEN i.total_minor ELSE 0 END) AS returned
          FROM page p JOIN sale_items i ON i.sale_id=p.id GROUP BY i.sale_id
        ), funds AS (
          SELECT f.sale_id,
            sum(CASE WHEN f.direction='receipt' THEN f.amount_minor ELSE 0 END) AS received,
            sum(CASE WHEN f.direction='refund' THEN f.amount_minor ELSE 0 END) AS refunded
          FROM page p JOIN payments f ON f.sale_id=p.id GROUP BY f.sale_id
        )
        SELECT p.id,p.invoice_no AS invoiceNo,p.customer_id AS customerId,
          p.customer_name AS customerName,p.created_at AS createdAt,
          coalesce(l.sold,0) AS soldMinor,coalesce(l.returned,0) AS returnedMinor,
          coalesce(f.received,0) AS receivedMinor,coalesce(f.refunded,0) AS refundedMinor,
          b.net_minor AS netMinor,b.paid_minor AS paidMinor,b.balance_minor AS balanceMinor
        FROM customers c LEFT JOIN page p ON p.customer_id=c.id
        LEFT JOIN lines l ON l.sale_id=p.id LEFT JOIN funds f ON f.sale_id=p.id
        LEFT JOIN sale_balances b ON b.sale_id=p.id AND b.customer_id=c.id
        WHERE c.id=? ORDER BY p.id DESC`).all(customerId,beforeId ?? null,beforeId ?? null,limit+1,customerId)
      if (!rows.length) return { ok:false, code:'NOT_FOUND' }
      const items = rows[0].id === null ? [] : rows.slice(0,limit).map(row => invoice(row,customerId))
      return { ok:true, data:{ items, more:rows.length > limit } }
    })
  }

  return {
    getCustomer, getCustomerBalance, getCustomerInvoices,
    listCustomers: (filter: CustomerFilter = {}) => page(filter,false,detail),
    lookupCustomers: (input: CustomerLookup) => page(input,true,match)
  }
}
