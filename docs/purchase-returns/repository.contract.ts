import type { PurchaseKey, PurchaseDetail, PurchasePayment, PurchaseError } from '../../src/shared/purchases'

type Result<T> = {ok:true, data:T} | {ok:false, code:PurchaseError |
  'INSUFFICIENT_STOCK' | 'INVALID_RETURN' | 'INVALID_REFUND' | 'INVALID_REASON'}
type PickLine = {itemId:number, quantityScaled:number}
export type Selection = {mode:'full'} | {mode:'partial', lines:readonly PickLine[]}
export interface Quote {
  purchaseId:number
  balanceBefore:number
  lines:readonly (PickLine & {
    previousScaled:number, discountMinor:number, grossMinor:number, netMinor:number
  })[]
  creditMinor:number
  debtReductionMinor:number
  newRefundMinor:number
  pendingMinor:number
  balanceAfter:number
}
type Draft = {purchaseId:number, selection:Selection}
type Receipt = {purchaseId:number, balanceMinor:number, refundIds:readonly number[]}
export interface PurchaseReturnRepository {
  lookup(key:PurchaseKey):Result<PurchaseDetail>
  quote(input:Draft):Result<Quote>
  post(input:Draft & {expected:Quote, reason:string, refunds:readonly PurchasePayment[]}):
    Result<Receipt & {returnItemIds:readonly number[]}>
  receive(input:{purchaseId:number, expectedPendingMinor:number, refunds:readonly PurchasePayment[]}):
    Result<Receipt>
}
