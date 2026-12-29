import test from 'node:test'
import assert from 'node:assert/strict'
import {setImmediate as flush} from 'node:timers/promises'
import {createAuthStore} from '../src/renderer/src/contexts/authStore.ts'

const out = { status: 'signedOut' }
const locked = { status: 'locked', username: 'owner', reason: 'inactivity' }
const session = {
  status: 'authenticated', authenticatedAt: 1, expiresAt: 100000,
  user: { id: 1, username: 'owner', displayName: 'محمد', role: 'admin' }
}
const credentials = { username: 'owner', password: 'only a test' }
const ok = state => ({ok:true,state})
const rights = {ok:true,permissions:['sales.create','users.manage']}
const denied = {ok:false,code:'AUTH_FAILED'}
function fixture(t, overrides={}) {
  const listeners = new Set()
  const bridge = {
    getSession:async()=>ok(out),
    getPermissions:async()=>rights,
    onSessionChanged(fn){listeners.add(fn);return ()=>listeners.delete(fn)},
    login:async()=>ok(session),logout:async()=>ok(out),
    lock:async()=>ok(locked),unlock:async()=>ok(session),...overrides
  }
  const store=createAuthStore(bridge)
  const emit=state=>{for(const fn of listeners)fn(state)}
  const stop=store.start()
  t.after(stop)
  return {bridge,store,emit,stop,listeners,s:store.getSnapshot,...store.actions}
}

test('starts without permissions and restores a session and immutable permissions',async t=>{
  const f=fixture(t,{getSession:async()=>ok(session)})
  assert.equal(f.s().status,'loading')
  assert.equal(f.can('users.manage'),false)
  await flush()
  assert.equal(f.s().session.user.id,1)
  assert.equal(f.can('users.manage'),true)
  assert.equal(f.can('expenses.manage'),false)
  assert.throws(()=>f.s().permissions.push('expenses.manage'))
})

test('login, lock, unlock and logout synchronize even without events',async t=>{
  const f=fixture(t)
  await flush()
  assert.equal((await f.login(credentials)).ok,true)
  assert.ok(f.can('sales.create'))
  const lock=f.lock()
  assert.equal(f.can('sales.create'),false)
  await lock
  assert.equal(f.s().session.reason,'inactivity')
  assert.equal((await f.unlock('password')).ok,true)
  assert.equal(f.s().status,'authenticated')
  await f.logout()
  assert.equal(f.s().status,'signedOut')
  assert.deepEqual(f.s().permissions,[])
})

test('a newer lock beats a delayed startup reply', async t=>{
  const first=Promise.withResolvers()
  const f=fixture(t,{getSession:()=>first.promise})
  f.emit(locked)
  first.resolve(ok(session))
  await flush()
  assert.equal(f.s().status,'locked')
})

for(const state of [locked,out]){
  test('stale permission replies cannot override '+state.status,async t=>{
    const read=Promise.withResolvers()
    const f=fixture(t,{getSession:async()=>ok(session),getPermissions:()=>read.promise})
    await flush()
    f.emit(state)
    read.resolve(rights)
    await flush()
    assert.equal(f.s().status,state.status)
    assert.equal(f.can('users.manage'),false)
  })
}

test('new user cannot inherit earlier user permissions',async t=>{
  const read=Promise.withResolvers()
  const f=fixture(t,{getPermissions:()=>read.promise})
  f.emit(session)
  f.bridge.getPermissions=async()=>({ok:true,permissions:['sales.create']})
  f.emit({...session,user:{...session.user,id:2,role:'cashier'}})
  await flush()
  read.resolve(rights)
  await flush()
  assert.equal(f.s().session.user.id,2)
  assert.ok(!f.can('users.manage'))
})

test('an early session event is synchronized once before login resolves',async t=>{
  const read=Promise.withResolvers()
  let calls=0
  const f=fixture(t,{getPermissions:()=>{calls++;return read.promise}})
  await flush()
  f.bridge.login=async()=>{ f.emit(session);return ok(session) }
  const pending=f.login(credentials)
  await flush()
  assert.equal(f.s().pending,'login')
  assert.equal(f.can('sales.create'),false)
  read.resolve(rights)
  assert.equal((await pending).ok,true)
  assert.equal(calls,1)
  assert.ok(f.can('sales.create'))
})

test('logout supersedes an unfinished login and ignores its late result',async t=>{
  const read=Promise.withResolvers()
  const f=fixture(t,{login:()=>read.promise})
  await flush()
  const pending=f.login(credentials)
  assert.equal((await f.login(credentials)).code,'BUSY')
  await f.logout()
  read.resolve(ok(session))
  assert.equal((await pending).code,'SESSION_EXPIRED')
  assert.equal(f.s().status,'signedOut')
})

test('system lock cancels an unlock in progress',async t=>{
  const read=Promise.withResolvers()
  const f=fixture(t,{getSession:async()=>ok(locked),unlock:()=>read.promise})
  await flush()
  const pending=f.unlock('password')
  f.emit({...locked,reason:'system'})
  read.resolve(ok(session))
  assert.equal((await pending).ok,false)
  assert.equal(f.s().session.reason,'system')
})

test('throttle feedback is available and clearable without storing credentials',async t=>{
  const error={ok:false,code:'THROTTLED',retryAfterSeconds:30}
  const f=fixture(t,{login:async()=>error})
  await flush()
  assert.deepEqual(await f.login(credentials),error)
  assert.deepEqual(f.s().error,error)
  assert.ok(!JSON.stringify(f.s()).includes(credentials.password))
  f.clearError()
  assert.equal(f.s().error,null)
})

test('permission errors fail closed and a refresh can recover',async t=>{
  const f=fixture(t,{getSession:async()=>ok(session),getPermissions:async()=>denied})
  await flush()
  assert.equal(f.s().status,'error')
  assert.equal(f.s().session,null)
  f.bridge.getPermissions=async()=>rights
  await f.refresh()
  assert.equal(f.can('users.manage'),true)
  f.bridge.getPermissions=async()=>({ok:true,permissions:[]})
  await f.refresh()
  assert.equal(f.s().status,'error')
  assert.ok(!f.can('users.manage'))
})

test('failed logout leaves no local access or internal details',async t=>{
  const f=fixture(t,{getSession:async()=>ok(session),logout:async()=>{throw Error('private')}})
  await flush()
  assert.deepEqual(await f.logout(),denied)
  assert.equal(f.s().status,'error')
  assert.equal(f.can('users.manage'),false)
  assert.equal(f.s().session,null)
})

test('Strict Mode remount leaves one listener and rejects stale callbacks',async t=>{
  const read=Promise.withResolvers()
  const f=fixture(t,{getSession:()=>read.promise})
  const old=[...f.listeners][0]
  f.stop()
  assert.equal(f.listeners.size,0)
  f.bridge.getSession=async()=>ok(out)
  const stop=f.store.start()
  assert.equal(f.listeners.size,1)
  old(session)
  read.resolve(ok(session))
  await flush()
  assert.equal(f.s().status,'signedOut')
  stop()
  assert.equal(f.listeners.size,0)
})

test('missing preload reports a safe error and refuses operations',async()=>{
  const store=createAuthStore(undefined)
  const stop=store.start()
  assert.deepEqual(store.getSnapshot().error,denied)
  assert.deepEqual(await store.actions.login(credentials),denied)
  stop()
})

test('password change discards cached permissions with or without an early notification', async t=>{
  for (const early of [true,false]) {
    const f=fixture(t,{getSession:async()=>ok(session),changePassword:async()=>{
      if(early) f.emit(out)
      return ok(out)
    }})
    await flush()
    assert.equal((await f.changePassword({currentPassword:'secret',newPassword:'new secret'})).ok,true)
    assert.equal(f.s().status,'signedOut')
    assert.equal(f.s().passwordChanged,true)
    assert.equal(f.can('sales.create'),false)
    assert.equal(JSON.stringify(f.s()).includes('secret'),false)
    assert.equal((await f.changePassword({})).code,'FORBIDDEN')
  }
})

test('a temporary password cannot restore stale permissions or open ordinary pages',async t=>{
  let calls=0
  const f=fixture(t,{getPermissions:async()=>{calls++;return rights}})
  await flush()
  f.emit(session)
  await flush()
  assert.equal(f.can('sales.create'),true)
  f.emit({...session,mustChangePassword:true})
  await flush()
  assert.equal(f.s().session.mustChangePassword,true)
  assert.equal(f.can('sales.create'),false)
  assert.equal(calls,1)
})
