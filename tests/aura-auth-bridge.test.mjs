import test, {after} from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { registerHooks } from 'node:module'
import { authChannels as c, permissionNames } from '../src/shared/authIpc.ts'
import { createPolicy } from '../src/main/editionPolicy.ts'
import { createPermissionService } from '../src/main/services/permissionService.ts'

let bridge
const ipc = new EventEmitter()
globalThis.__authMocks = {
  ipcRenderer:ipc,
  contextBridge:{exposeInMainWorld(name, api){
    assert.equal(name,'auraAuth')
    bridge=api
  }}
}
const hooks=registerHooks({resolve(spec,ctx,next){
  if(spec==='electron') return {
    shortCircuit:true,
    url:'data:text/javascript,export const {ipcRenderer,contextBridge}=globalThis.__authMocks'
  }
  if(spec==='./canExposeBridge') return next(spec+'.ts',ctx)
  return next(spec,ctx)
}})
process.isMainFrame=process.contextIsolated=process.sandboxed=true
await import('../src/preload/authBridge.ts')
hooks.deregister()
delete globalThis.__authMocks
after(()=>{
  delete process.isMainFrame
  delete process.contextIsolated
  delete process.sandboxed
})

const user={id:4,username:'fixture',displayName:'محمد',role:'admin'}
const state={status:'authenticated',user,authenticatedAt:1000,expiresAt:90000}
const privateState={...state,user:{...user,passwordHash:'private'},token:'hidden'}
const locked={status:'locked',username:user.username,reason:'manual'}
const out={status:'signedOut'}
const failed={ok:false,code:'AUTH_FAILED'}

test('authenticated replies contain only public fields',async()=>{
  ipc.invoke=async()=>({ok:true,state:privateState,secret:'hidden'})
  assert.deepEqual(await bridge.login({username:'fixture',password:'fixture'}),{ok:true,state})
  assert.deepEqual(await bridge.getSession(),{ok:true,state})
  assert.deepEqual(await bridge.unlock('fixture'),{ok:true,state})
})
test('only the expected state is accepted for each command',async()=>{
  ipc.invoke=async()=>({ok:true,state:{...locked,user}})
  assert.deepEqual(await bridge.lock(),{ok:true,state:locked})
  assert.deepEqual(await bridge.unlock('fixture'),failed)
  ipc.invoke=async()=>({ok:true,state:{...out,username:'ignored'}})
  assert.deepEqual(await bridge.logout(),{ok:true,state:out})
  assert.deepEqual(await bridge.lock(),failed)
})
test('missing fields, unsupported roles and invalid statuses fail closed',async()=>{
  for(const malformed of [null,{}, {status:'unknown'}, {...state,user:{...user,role:'owner'}},
    {...state,expiresAt:'forever'}, {...locked,reason:'bad'}]){
    ipc.invoke=async()=>({ok:true,state:malformed})
    assert.deepEqual(await bridge.getSession(),failed)
  }
})
test('server errors and transport exceptions never expose internal text',async()=>{
  ipc.invoke=async()=>{throw Error('private internal path')}
  assert.deepEqual(await bridge.unlock('fixture'),failed)
  assert.deepEqual(await bridge.getPermissions(),failed)
  ipc.invoke=async()=>({ok:false,code:'unknown',error:'sensitive'})
  assert.deepEqual(await bridge.getSession(),failed)
  for(const code of ['FORBIDDEN','BUSY','INVALID_CREDENTIALS','INVALID_INPUT','SESSION_EXPIRED','AUTH_FAILED']){
    ipc.invoke=async()=>({ok:false,code,detail:'sensitive'})
    assert.deepEqual(await bridge.getSession(),{ok:false,code})
  }
})
test('throttle responses validate positive whole seconds',async()=>{
  for(const n of [0,-1,NaN,0.5,'30',30]){
    ipc.invoke=async()=>({ok:false,code:'THROTTLED',retryAfterSeconds:n,secret:1})
    assert.deepEqual(await bridge.unlock('fixture'),n===30?{ok:false,code:'THROTTLED',retryAfterSeconds:30}:failed)
  }
})
test('permission names match main policy and reject unknown entries',async()=>{
  const service=createPermissionService({getStateForAuthorization:()=>state},createPolicy(false,'pro'))
  assert.deepEqual([...permissionNames].sort(),[...service.list()].sort())
  ipc.invoke=async()=>({ok:true,permissions:service.list()})
  const result=await bridge.getPermissions()
  assert.deepEqual(result.permissions,service.list())
  assert.ok(Object.isFrozen(result.permissions))
  for(const list of [['fake'],['constructor'],[{}],null]){
    ipc.invoke=async()=>({ok:true,permissions:list})
    assert.deepEqual(await bridge.getPermissions(),failed)
  }
})
test('session listener receives one public state, never an Electron event',()=>{
  const events=[]
  const stop=bridge.onSessionChanged((...args)=>events.push(args))
  ipc.emit(c.sessionChanged,{sender:ipc},privateState,'secret')
  ipc.emit(c.sessionChanged,{sender:ipc},{...locked,user})
  ipc.emit(c.sessionChanged,{sender:ipc},{status:'unexpected'})
  stop()
  assert.deepEqual(events,[[state],[locked],[out]])
})
test('unsubscribe is idempotent and removes only its own listener',()=>{
  let calls=0
  const listener=()=>calls++
  const a=bridge.onSessionChanged(listener)
  const b=bridge.onSessionChanged(listener)
  const late=ipc.listeners(c.sessionChanged)[0]
  a()
  a()
  late({},state)
  ipc.emit(c.sessionChanged,{},state)
  assert.equal(calls,1)
  b()
  assert.equal(ipc.listenerCount(c.sessionChanged),0)
  assert.throws(()=>bridge.onSessionChanged('invalid'),TypeError)
})

test('password changes expose only signed-out results and safe failures',async()=>{
  const input={currentPassword:'old',newPassword:'test only password'}
  ipc.invoke=async(channel,body)=>{
    assert.equal(channel,c.changePassword)
    assert.deepEqual(body,input)
    return {ok:true,state:{status:'signedOut',passwordHash:'hidden'},extra:'private'}
  }
  assert.deepEqual(await bridge.changePassword(input),{ok:true,state:out})
  ipc.invoke=async()=>({ok:true,state:privateState})
  assert.deepEqual(await bridge.changePassword(input),failed)
})

test('preload preserves a required password change without private fields',async()=>{
  ipc.invoke=async()=>({ok:true,state:{...privateState,mustChangePassword:true}})
  assert.deepEqual((await bridge.getSession()).state,{...state,mustChangePassword:true})
  ipc.invoke=async()=>({ok:true,state:{...privateState,mustChangePassword:'true'}})
  assert.deepEqual(await bridge.getSession(),failed)
})
