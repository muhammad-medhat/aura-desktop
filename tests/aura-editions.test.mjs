import test from 'node:test'
import assert from 'node:assert/strict'
import { createPolicy } from '../src/main/editionPolicy.ts'

const standard = createPolicy(false)
const pro = createPolicy(false, 'pro')
test('only explicit development preview enables Pro', () => {
  for (const policy of [standard, createPolicy(true,'pro'), createPolicy(false,'invalid')]) {
    assert.equal(policy.info.edition,'standard')
    assert.equal(policy.info.features.purchases,false)
  }
  assert.equal(pro.info.edition,'pro')
})
test('edition matrix', () => {
  const exclusive = ['suppliers','purchases','supplierBalances','creditSales','expenses','advancedReports','advancedPermissions','securityAudit']
  assert.equal(Object.keys(standard.info.features).length,27)
  for (const [key, value] of Object.entries(standard.info.features)) {
    assert.equal(value,!exclusive.includes(key))
    assert.equal(pro.info.features[key],true)
  }
})
test('blocked operations have no side effects', () => {
  let calls = 0
  const save = n => { calls++; return n }
  assert.throws(() => standard.guard('expenses',save)(4), /FEATURE_UNAVAILABLE/)
  assert.throws(() => pro.requireFeature('unknown'), /FEATURE_UNAVAILABLE/)
  assert.equal(calls,0)
  assert.equal(pro.guard('expenses',save)(4),4)
  assert.equal(calls,1)
})
test('renderer copy cannot grant access', () => {
  const copy = structuredClone(standard.info)
  copy.features.purchases = true
  assert.throws(() => standard.requireFeature('purchases'))
  assert.throws(() => { standard.info.features.purchases = true })
})
test('only Pro can leave a balance, with a customer', () => {
  standard.checkCheckout(0,null)
  assert.throws(() => standard.checkCheckout(1,1), /FEATURE_UNAVAILABLE/)
  assert.throws(() => pro.checkCheckout(1,null), /CUSTOMER_REQUIRED/)
  assert.throws(() => pro.checkCheckout(-1,1), /INVALID_BALANCE/)
  pro.checkCheckout(1,1)
})
