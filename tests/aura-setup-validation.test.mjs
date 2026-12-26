import test from 'node:test'
import assert from 'node:assert/strict'
import { validateStore, validateAdmin, validatePassword, validateConfirmation, validateSetup }
  from '../src/renderer/src/features/setup/utils/setupValidation.ts'
import { ar } from '../src/renderer/src/features/setup/locales/ar.ts'
import { en } from '../src/renderer/src/features/setup/locales/en.ts'
import { createSetupHandlers } from '../src/main/setupHandlers.ts'

const store = {storeNameAr:' متجري ',storeNameEn:'',phone:'',address:'',taxNumber:'',currency:'EGP'}
const password = ' كلمة مرور للتجربة فقط '
const admin = {displayName:' محمد ',username:' owner ',password,confirmPassword:password}
const seen = new Set()
function check(actual, expected) {
  assert.equal(actual, expected)
  assert.ok(en.validation[actual] && ar.validation[actual])
  seen.add(actual)
}
test('either store name is sufficient, and both may be supplied',()=>{
  assert.deepEqual(validateStore(store),{})
  for(const storeNameAr of ['', 'متجر']) {
    assert.deepEqual(validateStore({...store,storeNameAr,storeNameEn:'Shop'}),{})
  }
  check(validateStore({...store,storeNameAr:'  '}).storeNameAr,'storeNameRequired')
})
test('store field limits and unsupported characters',()=>{
  for(const [k,n] of Object.entries({storeNameAr:150,storeNameEn:150,phone:40,address:300,taxNumber:60})){
    assert.deepEqual(validateStore({...store,[k]:'x'.repeat(n)}),{})
    check(validateStore({...store,[k]:'x'.repeat(n+1)})[k],k.startsWith('storeName')?'storeNameTooLong':k+'TooLong')
  }
  check(validateStore({...store,address:'a\nb'}).address,'invalidText')
})
test('supported currency codes only',()=>{
  for(const currency of Object.keys(en.currencies)) assert.deepEqual(validateStore({...store,currency}),{})
  for(const currency of ['','XXX','constructor']) check(validateStore({...store,currency}).currency,'currencyRequired')
})
test('administrator names',()=>{
  for(const key of ['displayName','username']){
    check(validateAdmin({...admin,[key]:' '})[key],key+'Required')
    check(validateAdmin({...admin,[key]:'a'.repeat(101)})[key],'accountNameTooLong')
  }
})
test('Unicode code points, byte limit and malformed text',()=>{
  check(validatePassword(' '.repeat(20)),'passwordRequired')
  check(validatePassword('🌙'.repeat(14)),'passwordTooShort')
  assert.equal(validatePassword('🌙'.repeat(15)),undefined)
  assert.equal(validatePassword('ع'.repeat(512)),undefined)
  check(validatePassword('ع'.repeat(513)),'passwordTooLong')
  check(validatePassword('x'.repeat(15)+'\ud800'),'invalidText')
})
test('confirmation is exact and invalid forms have no input',()=>{
  check(validateConfirmation(password,''),'confirmPasswordRequired')
  check(validateConfirmation(password,password.trim()),'passwordMismatch')
  const result=validateSetup({store,admin:{...admin,confirmPassword:'wrong'}})
  assert.equal(result.valid,false)
  assert.equal('input' in result,false)
})
test('real main handler accepts the payload without writing any database',async()=>{
  const result=validateSetup({store,admin:{...admin,role:'admin'}})
  assert.equal(result.valid,true)
  assert.equal(result.input.password,password)
  assert.equal(result.input.username,'owner')
  assert.equal(result.input.storeNameAr,'متجري')
  assert.equal('confirmPassword' in result.input,false)
  assert.equal('role' in result.input,false)
  const handlers=createSetupHandlers(()=>true,()=>({screen:'setup'}),{createFirstAdmin:async()=>({})})
  assert.deepEqual(await handlers.completeSetup(null,result.input),{ok:true,state:{screen:'login'}})
})
test('all validation messages exercised in both languages',()=>{
  assert.deepEqual(seen,new Set(Object.keys(en.validation)))
  assert.deepEqual(seen,new Set(Object.keys(ar.validation)))
})
