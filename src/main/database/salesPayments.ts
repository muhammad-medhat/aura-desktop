import type { DatabaseSync } from 'node:sqlite'
import { isProxy } from 'node:util/types'
import type { PostedSale, PostSaleInput, SalePayment, SaleResult } from '../../shared/sales'
import type { PermissionService } from '../services/permissionService'
import { createSalesInvoice } from './salesInvoiceRepository.ts'

interface Receipt {
  method: SalePayment['method']
  amountMinor: number
  reference: string | null
}

function fields(value: unknown, keys: string[]): boolean {
  if (!value || typeof value !== 'object' || isProxy(value) || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return (proto === Object.prototype || proto === null) &&
    Reflect.ownKeys(value).length === keys.length && keys.every(key=>{
      const d = Object.getOwnPropertyDescriptor(value,key)
      return d?.enumerable && 'value' in d
    })
}

function plan(total: number, payments: readonly SalePayment[]) {
  if (isProxy(payments) || !Array.isArray(payments) || Object.getPrototypeOf(payments) !== Array.prototype ||
      payments.length > 10 || Reflect.ownKeys(payments).length !== payments.length + 1) return null
  let due = total
  let cash = 0
  const receipts: Receipt[] = []
  for (let i=0; i<payments.length; i++) {
    const d = Object.getOwnPropertyDescriptor(payments,i)
    if (!d?.enumerable || !('value' in d)) return null
    const p = d.value
    if (!p || typeof p !== 'object' || isProxy(p)) return null
    const method = Object.getOwnPropertyDescriptor(p,'method')?.value
    if (method === 'cash') {
      if (!fields(p,['method','tenderedMinor']) || cash ||
          !Number.isSafeInteger(p.tenderedMinor) || p.tenderedMinor <= 0) return null
      cash = p.tenderedMinor
      continue
    }
    if (method !== 'card' && method !== 'transfer' && method !== 'wallet') return null
    const hasRef = Object.prototype.hasOwnProperty.call(p,'reference')
    if (!fields(p,hasRef ? ['method','amountMinor','reference'] : ['method','amountMinor']) ||
        !Number.isSafeInteger(p.amountMinor) || p.amountMinor <= 0 || p.amountMinor > due) return null
    let reference: string | null = null
    if (hasRef) {
      const raw = p.reference
      if (typeof raw !== 'string' || raw.length > 200 || /[\p{C}\p{Zl}\p{Zp}]/u.test(raw)) return null
      reference = raw.trim()
      // References are external transaction IDs only. Reject card-number-shaped values.
      if (!reference || [...reference].length > 100 || /^(?:\p{Nd}[ -]*){12,19}$/u.test(reference)) return null
    }
    due -= p.amountMinor
    receipts.push({method,amountMinor:p.amountMinor,reference})
  }
  if (cash && !due) return null
  const applied = Math.min(cash,due)
  if (applied) receipts.push({method:'cash',amountMinor:applied,reference:null})
  const balanceMinor = due - applied
  return {receipts,paidMinor:total-balanceMinor,balanceMinor,changeMinor:cash-applied}
}

// Main process only. Records confirmed tenders. Never contact a payment provider under the lock.
export function postSale(db: DatabaseSync, permissions: PermissionService,
  input: PostSaleInput): SaleResult<PostedSale> {
  try {
    const actor = permissions.requirePermission('sales.create')
    if (!actor || permissions.requirePermission('products.lookup') !== actor) return {ok:false,code:'FORBIDDEN'}
    if (!fields(input,['customerId','discountMinor','lines','expectedTotalMinor','payments'])) {
      return {ok:false,code:'INVALID_INPUT'}
    }
    const {customerId,discountMinor,lines,expectedTotalMinor,payments} = input
    if (customerId !== null && permissions.requirePermission('customers.lookup') !== actor) {
      return {ok:false,code:'FORBIDDEN'}
    }
    if (!Number.isSafeInteger(expectedTotalMinor) || expectedTotalMinor < 0) return {ok:false,code:'INVALID_INPUT'}
    // The invoice guard compares this total against the locked, repriced cart before settlement.
    const settlement = plan(expectedTotalMinor,payments)
    if (!settlement) return {ok:false,code:'INVALID_PAYMENT'}
    const {receipts,paidMinor,balanceMinor,changeMinor} = settlement
    const result = createSalesInvoice(db,permissions,{customerId,discountMinor,lines},expectedTotalMinor,
      ({saleId,totalMinor},actorId)=>{
        if (permissions.requirePermission('sales.create') !== actor || actorId !== actor.id) {
          return {ok:false,code:'FORBIDDEN'}
        }
        const insert = db.prepare(`INSERT INTO payments(sale_id,user_id,direction,method,amount_minor,reference)
          VALUES(?,?,'receipt',?,?,?)`)
        for (const r of receipts) {
          if (insert.run(saleId,actorId,r.method,r.amountMinor,r.reference).changes !== 1) {
            return {ok:false,code:'FAILED'}
          }
        }
        const rows = db.prepare('SELECT * FROM payments WHERE sale_id=? ORDER BY id').all(saleId)
        const totals = db.prepare('SELECT * FROM sale_balances WHERE sale_id=?').get(saleId)
        if (totals?.net_minor !== totalMinor || totals.paid_minor !== paidMinor ||
            totals.balance_minor !== balanceMinor || rows.length !== receipts.length ||
            rows.some((row,i)=>row.user_id !== actorId || row.direction !== 'receipt' ||
              row.method !== receipts[i].method || row.amount_minor !== receipts[i].amountMinor ||
              row.reference !== receipts[i].reference)) return {ok:false,code:'FAILED'}
        return {ok:true,data:{paidMinor}}
      },balanceMinor)
    if (!result.ok) return result
    return {ok:true,data:{...result.data,paidMinor,balanceMinor,changeMinor}}
  } catch {
    return {ok:false,code:'FORBIDDEN'}
  }
}
