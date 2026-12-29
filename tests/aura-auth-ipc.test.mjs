import { securityAuditMigration } from '../src/main/database/migrations/015-security-audit.ts'
import { staffPasswordMigration } from '../src/main/database/migrations/014-staff-password-change.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { EventEmitter } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { createAuthService } from '../src/main/services/authService.ts'
import { createPermissionService } from '../src/main/services/permissionService.ts'
import { createPolicy } from '../src/main/editionPolicy.ts'
import { hashPassword } from '../src/main/services/passwordService.ts'
import { rolesUsersMigration } from '../src/main/database/migrations/002-roles-users.ts'
import { defaultRolesMigration } from '../src/main/database/migrations/009-default-roles.ts'
import { authChannels as c } from '../src/shared/authIpc.ts'

// Use the real IPC adapter, SQLite, scrypt, authentication and edition services.
// Only Electron transport and window events are simulated.
const channels = new Map()
globalThis.__authIpcTest = {
  handle(channel, handler) {
    if (channels.has(channel)) throw Error('duplicate channel')
    channels.set(channel, handler)
  },
  removeHandler(channel) { channels.delete(channel) }
}
const hooks = registerHooks({ resolve(name, ctx, next) {
  if (name === 'electron') return {
    shortCircuit: true,
    url: 'data:text/javascript,export const ipcMain=globalThis.__authIpcTest'
  }
  return next(name,ctx)
}})
const {registerAuthIpc} = await import('../src/main/authIpc.ts')
hooks.deregister()
delete globalThis.__authIpcTest

const denied = {ok:false,code:'FORBIDDEN'}
const invalid = {ok:false,code:'INVALID_INPUT'}
const out = {ok:true,state:{status:'signedOut'}}
const password = 'Test only secret 123 تجربة'
const credentials = {username:'owner',password}
const hash = await hashPassword(password)
const url = 'file:///C:/Aura/out/renderer/index.html'

function fixture(t, edition='standard') {
  const db = new DatabaseSync(':memory:')
  db.exec(rolesUsersMigration.sql)
  db.exec(staffPasswordMigration.sql)
  db.exec(securityAuditMigration.sql)
  db.exec(defaultRolesMigration.sql)
  db.prepare("INSERT INTO users(role_id,username,display_name,password_hash) SELECT id,'owner','محمد',? FROM roles WHERE code='admin'").run(hash)
  const auth = createAuthService(db)
  const permissions = createPermissionService(auth, createPolicy(false,edition))
  function attach() {
    const sent=[]
    const frame={url,detached:false,send:(...args)=>sent.push(structuredClone(args))}
    const owner=Object.assign(new EventEmitter(),{mainFrame:frame,getURL:()=>frame.url,isDestroyed:()=>false})
    const win=Object.assign(new EventEmitter(),{webContents:owner})
    const event={sender:owner,senderFrame:frame}
    const call=(command,...args)=>channels.get(c[command])(event,...args)
    const detach=registerAuthIpc(win,url,auth,permissions,db)
    owner.emit('did-navigate')
    return {owner,win,frame,sent,event,call,detach}
  }
  const window=attach()
  t.after(()=>{
    window.detach()
    auth.dispose()
    if(db.isOpen)db.close()
    channels.clear()
  })
  return {...window,auth,permissions,db,attach}
}

test('seven authentication commands, five staff commands, one audit reader and one outbound-only event',t=>{
  fixture(t)
  assert.equal(channels.size,13)
  assert.equal(channels.has(c.sessionChanged),false)
  assert.equal(new Set(Object.values(c)).size,8)
})

test('foreign windows, subframes, missing frames and detached frames cannot invoke any command',async t=>{
  const {event,frame,db,sent}=fixture(t)
  for (const handler of channels.values()) {
    for(const bad of [{...event,sender:{}},{...event,senderFrame:{...frame}},{...event,senderFrame:null}]){
      assert.deepEqual(await handler(bad,credentials),denied)
    }
    frame.detached=true
    assert.deepEqual(await handler(event),denied)
    frame.detached=false
  }
  assert.equal(db.prepare('SELECT last_login_at FROM users').get().last_login_at,null)
  assert.deepEqual(sent,[])
})

test('URL comparison permits hashes but rejects query changes and wrong owner URL',async t=>{
  const {frame,owner,call}=fixture(t)
  frame.url=url+'#pos'
  assert.deepEqual(await call('getSession'),out)
  frame.url=url+'?other'
  assert.deepEqual(await call('getSession'),denied)
  frame.url=url
  owner.getURL=()=> 'https://untrusted.invalid/'
  assert.deepEqual(await call('getSession'),denied)
})

test('wrong argument counts, extra role, oversized password and object unlock are refused',async t=>{
  const {call}=fixture(t)
  for(const op of ['getSession','getPermissions','lock','logout']) assert.deepEqual(await call(op,{}),invalid)
  for(const op of ['login','unlock','changePassword']){
    assert.deepEqual(await call(op),invalid)
    assert.deepEqual(await call(op,credentials,{}),invalid)
  }
  assert.deepEqual(await call('login',{...credentials,role:'admin'}),invalid)
  assert.deepEqual(await call('login',{...credentials,password:'x'.repeat(1025)}),invalid)
  assert.deepEqual(await call('unlock',credentials),invalid)
})

test('real login, lock, unlock and logout publish only public states',async t=>{
  const {call,sent}=fixture(t)
  assert.deepEqual(await call('getSession'),out)
  assert.deepEqual(await call('getPermissions'),{ok:true,permissions:[]})
  const login=await call('login',credentials)
  assert.equal(login.state.user.role,'admin')
  assert.deepEqual(await call('getSession'),login)
  const list=await call('getPermissions')
  assert.ok(list.permissions.includes('users.manage'))
  assert.ok(!list.permissions.includes('expenses.manage'))
  assert.equal((await call('lock')).state.status,'locked')
  assert.deepEqual(await call('getPermissions'),{ok:true,permissions:[]})
  assert.equal((await call('unlock','wrong')).code,'INVALID_CREDENTIALS')
  assert.equal((await call('unlock',password)).state.status,'authenticated')
  assert.deepEqual(await call('logout'),out)
  assert.deepEqual(sent.map(([key,state])=>[key,state.status]),
    ['authenticated','locked','authenticated','signedOut'].map(s=>[c.sessionChanged,s]))
  const data=JSON.stringify([sent,login])
  for(const secret of [hash,password,'passwordHash','fingerprint']) assert.ok(!data.includes(secret))
})

test('Pro permissions reflect live account changes and issue invalidation',async t=>{
  const {call,db,sent}=fixture(t,'pro')
  await call('login',credentials)
  assert.ok((await call('getPermissions')).permissions.includes('expenses.manage'))
  db.exec('UPDATE users SET is_active=0')
  assert.deepEqual(await call('getPermissions'),{ok:true,permissions:[]})
  assert.deepEqual(sent.at(-1),[c.sessionChanged,out.state])
})

test('notifications never go to unrelated pages',async t=>{
  const {call,frame,auth,sent}=fixture(t)
  await call('login',credentials)
  frame.url='https://untrusted.invalid/'
  auth.systemLock()
  assert.equal(sent.length,1)
})

test('hash changes and subframe navigation preserve session, reload revokes it',async t=>{
  const {call,owner}=fixture(t)
  await call('login',credentials)
  owner.emit('did-start-navigation',{isMainFrame:true,isSameDocument:true,url:url+'#a'})
  owner.emit('did-start-navigation',{isMainFrame:false,isSameDocument:false,url})
  assert.equal((await call('getSession')).state.status,'authenticated')
  owner.emit('did-start-navigation',{isMainFrame:true,isSameDocument:false,url})
  assert.deepEqual(await call('getSession'),denied)
  owner.emit('did-navigate')
  assert.deepEqual(await call('getSession'),out)
})

for(const reason of ['did-start-navigation','render-process-gone','destroyed','closed']){
  test(reason+' cancels pending login, suppresses notifications and leaves timestamp untouched',async t=>{
    const {call,owner,win,sent,auth,db}=fixture(t)
    const pending=call('login',credentials)
    if(reason==='closed') win.emit('closed')
    else owner.emit(reason,{isMainFrame:true,isSameDocument:false,url})
    if(reason==='did-start-navigation') owner.emit('did-navigate')
    assert.deepEqual(await pending,denied)
    assert.deepEqual(await auth.getSession(),out)
    assert.deepEqual(sent,[])
    assert.equal(db.prepare('SELECT last_login_at FROM users').get().last_login_at,null)
    if(reason==='destroyed'||reason==='closed') assert.equal(channels.size,0)
  })
}

test('closing and recreating the window preserves throttle but removes old listeners',async t=>{
  const {call,win,owner,attach}=fixture(t)
  for(let i=0;i<5;i++) await call('login',{...credentials,password:'wrong'})
  win.emit('closed')
  assert.equal(channels.size,0)
  assert.equal(owner.listenerCount('did-start-navigation'),0)
  const next=attach()
  try { assert.equal((await next.call('login',credentials)).code,'THROTTLED') }
  finally { next.detach() }
})

test('database errors return a public failure without internals',async t=>{
  const {call,db}=fixture(t)
  await call('login',credentials)
  db.close()
  assert.deepEqual(await call('getPermissions'),{ok:false,code:'AUTH_FAILED'})
  assert.deepEqual(await call('getSession'),out)
})

test('partial registration failure rolls back only owned channels',t=>{
  const {detach,attach}=fixture(t)
  detach()
  const original=()=>{}
  channels.set(c.lock,original)
  assert.throws(attach,/duplicate channel/)
  assert.deepEqual([...channels.keys()],[c.lock])
  assert.equal(channels.get(c.lock),original)
})

const replacement = '  متجر النور fresh 🌟 phrase  '
const change = { currentPassword: password, newPassword: replacement }
for (const role of ['admin','manager','cashier']) {
  test('password change for '+role+' invalidates session and replaces only own credentials', async t => {
    const { db, call, sent } = fixture(t)
    db.prepare('UPDATE users SET role_id = (SELECT id FROM roles WHERE code = ?)').run(role)
    db.prepare("INSERT INTO users(role_id,username,display_name,password_hash) SELECT id,'other','Other',? FROM roles WHERE code='cashier'").run(hash)
    assert.equal((await call('login',credentials)).ok,true)
    assert.deepEqual(await call('changePassword',change),out)
    assert.deepEqual(await call('getSession'),out)
    assert.deepEqual((await call('getPermissions')).permissions,[])
    assert.equal(sent.at(-1)[1].status,'signedOut')
    assert.equal(JSON.stringify(sent).includes(replacement),false)
    assert.equal(db.prepare("SELECT password_hash FROM users WHERE username='other'").get().password_hash, hash)
    const stored = db.prepare("SELECT password_hash FROM users WHERE username='owner'").get().password_hash
    assert.ok(stored.startsWith('scrypt$') && stored !== hash && !stored.includes(replacement))
    assert.equal((await call('login',credentials)).code,'INVALID_CREDENTIALS')
    assert.equal((await call('login',{...credentials,password:replacement})).ok,true)
  })
}

test('password change rejects bad input, extra targets, reuse and weak secrets',async t=>{
  const { call, db } = fixture(t)
  assert.equal((await call('changePassword',change)).code,'SESSION_EXPIRED')
  await call('login', credentials)
  for (const input of [null, [], {}, { ...change, id: 2 },{...change, username:'other'},
    ...[password, 12, 'short', ' '.repeat(20), 'x'.repeat(15), '123456789012345',
      'abcd'.repeat(5), '🌟'.repeat(257), 'abc def ghi jkl mn\uD800'].map(newPassword=>({...change,newPassword}))]) {
    assert.deepEqual(await call('changePassword',input),invalid)
  }
  await call('lock')
  assert.equal((await call('changePassword',change)).code,'SESSION_EXPIRED')
  assert.equal(db.prepare('SELECT password_hash FROM users').get().password_hash,hash)
})

test('wrong current passwords share the login and unlock throttle',async t=>{
  const { call, db } = fixture(t)
  await call('login',credentials)
  for(let n=1;n<=5;n++){
    const result=await call('changePassword',{...change,currentPassword:'wrong'})
    assert.equal(result.code,n===5?'THROTTLED':'INVALID_CREDENTIALS')
  }
  assert.equal((await call('changePassword',change)).code,'THROTTLED')
  await call('lock')
  assert.equal((await call('unlock',password)).code,'THROTTLED')
  assert.equal(db.prepare('SELECT password_hash FROM users').get().password_hash,hash)
})

for(const reason of ['systemLock','logout','disabled','untrusted','external update']){
  test('password change aborts during '+reason,async t=>{
    const { call, auth, db, frame }=fixture(t)
    await call('login',credentials)
    const pending=call('changePassword',change)
    if(reason==='systemLock') auth.systemLock()
    if(reason==='logout') await call('logout')
    if(reason==='disabled') db.exec('UPDATE users SET is_active=0')
    if(reason==='untrusted') frame.url='about:blank'
    if(reason==='external update') db.exec("UPDATE users SET password_hash='another-hash'")
    assert.equal((await pending).ok,false)
    assert.equal(db.prepare('SELECT password_hash FROM users').get().password_hash,
      reason==='external update'?'another-hash':hash)
  })
}

test('concurrent changes are refused and failed SQLite writes leave credentials intact',async t=>{
  const { call, db } = fixture(t)
  await call('login',credentials)
  db.exec("CREATE TRIGGER fail_change BEFORE UPDATE OF password_hash ON users BEGIN SELECT RAISE(ABORT,'hidden'); END")
  const pending=call('changePassword',change)
  assert.equal((await call('changePassword',change)).code,'BUSY')
  assert.deepEqual(await pending,{ok:false,code:'AUTH_FAILED'})
  assert.equal(db.prepare('SELECT password_hash FROM users').get().password_hash,hash)
})

import { staffChannels } from '../src/shared/staff.ts'
const profile = { username:'nora', displayName:'نورا', role:'cashier' }
const staffPassword = 'Jasmine over the Nile 817'
const newStaff = { ...profile, password:staffPassword }
function staffFixture(t) {
  const f=fixture(t)
  const staff=(command,...args)=>channels.get(staffChannels[command])(f.event,...args)
  return {...f,staff}
}

test('staff lifecycle preserves identity and enforces active status, roles and password changes',async t=>{
  const {call,staff,db}=staffFixture(t)
  assert.deepEqual(await staff('list'),denied)
  await call('login',credentials)
  assert.deepEqual(await staff('list'),{ok:true,users:[]})
  const created=await staff('create',newStaff)
  const id=created.users[0].id
  assert.deepEqual(created.users,[{...profile,id,active:true,mustChangePassword:true,lastLogin:null}])
  assert.equal(JSON.stringify(created).includes(staffPassword),false)
  assert.ok(db.prepare('SELECT password_hash FROM users WHERE id=?').get(id).password_hash.startsWith('scrypt$'))
  await call('logout')
  assert.equal((await call('login',{username:profile.username,password:staffPassword})).state.user.role,'cashier')
  for(const op of Object.keys(staffChannels)) assert.deepEqual(await staff(op,newStaff),denied)
  await call('logout')
  await call('login',credentials)
  const edited=await staff('edit',{...profile,id,role:'manager',username:'noura',displayName:'Noura'})
  assert.equal(edited.users[0].id,id)
  assert.equal(edited.users[0].role,'manager')
  assert.equal(edited.users[0].displayName,'Noura')
  assert.ok(edited.users[0].lastLogin)
  assert.equal((await staff('setActive',{id,active:false})).users[0].active,false)
  assert.equal((await staff('resetPassword',{id,password:staffPassword})).code,'WEAK')
  assert.equal((await staff('resetPassword',{id,password:replacement})).users[0].active,false)
  await call('logout')
  const changed={username:'noura',password:replacement}
  assert.equal((await call('login',changed)).code,'INVALID_CREDENTIALS')
  await call('login',credentials)
  assert.equal((await staff('setActive',{id,active:true})).users[0].active,true)
  await call('logout')
  assert.equal((await call('login',{...changed,password:staffPassword})).code,'INVALID_CREDENTIALS')
  assert.equal((await call('login',changed)).state.user.role,'manager')
  for(const op of Object.keys(staffChannels)) assert.deepEqual(await staff(op,newStaff),denied)
})

test('staff rejects administrator targets, privileged roles, weak passwords and invalid arguments',async t=>{
  const {call,staff,db}=staffFixture(t)
  await call('login',credentials)
  for(const op of ['edit','resetPassword','setActive']){
    const args=op==='edit'?profile:op==='setActive'?{active:false}:{password:replacement}
    assert.equal((await staff(op,{id:1,...args})).code,'STALE')
  }
  for(const input of [null,[],{...newStaff,role:'admin'},{...newStaff,username:' '},
    {...newStaff,active:true},{...newStaff,displayName:'bad\nname'}]){
    assert.equal((await staff('create',input)).code,'INVALID')
  }
  assert.equal((await staff('list',{})).code,'INVALID')
  assert.equal((await staff('create',{...newStaff,password:'short'})).code,'WEAK')
  assert.equal((await staff('create',{...newStaff,username:'OWNER'})).code,'DUPLICATE')
  assert.equal(db.prepare('SELECT count(*) n FROM users').get().n,1)
  assert.equal(db.prepare('SELECT password_hash FROM users').get().password_hash,hash)
  await call('lock')
  assert.deepEqual(await staff('list'),denied)
})

test('duplicate staff names, role escalation, unexpected fields and invalid status never modify accounts',async t=>{
  const {call,staff}=staffFixture(t)
  await call('login',credentials)
  const result=await staff('create',newStaff)
  const id=result.users[0].id
  assert.equal((await staff('edit',{...profile,id,role:'admin'})).code,'INVALID')
  assert.equal((await staff('edit',{...profile,id,username:'owner'})).code,'DUPLICATE')
  assert.equal((await staff('setActive',{id,active:1})).code,'INVALID')
  assert.equal((await staff('resetPassword',{id,password:replacement,role:'admin'})).code,'INVALID')
  assert.deepEqual(await staff('list'),result)
})

test('a lock interrupts account creation and concurrent mutations are blocked',async t=>{
  const {call,staff,auth,db}=staffFixture(t)
  await call('login',credentials)
  const pending=staff('create',newStaff)
  assert.equal((await staff('create',newStaff)).code,'BUSY')
  auth.systemLock()
  assert.deepEqual(await pending,denied)
  assert.equal(db.prepare('SELECT count(*) n FROM users').get().n,1)
})

test('losing the trusted frame during reset leaves the password unchanged',async t=>{
  const {call,staff,frame,db}=staffFixture(t)
  await call('login',credentials)
  const id=(await staff('create',newStaff)).users[0].id
  const read=()=>db.prepare('SELECT password_hash FROM users WHERE id=?').get(id).password_hash
  const before=read()
  const pending=staff('resetPassword',{id,password:replacement})
  frame.detached=true
  assert.deepEqual(await pending,denied)
  assert.equal(read(),before)
})

test('a database write error rolls back and returns a public error',async t=>{
  const {call,staff,db}=staffFixture(t)
  await call('login',credentials)
  db.exec("CREATE TRIGGER abort_staff BEFORE INSERT ON users BEGIN SELECT RAISE(ABORT,'hidden detail'); END")
  assert.deepEqual(await staff('create',newStaff),{ok:false,code:'FAILED'})
  assert.equal(db.isTransaction,false)
  assert.deepEqual(await staff('list'),{ok:true,users:[]})
})

for (const role of ['cashier','manager']) {
  test('mandatory change on first login and after reset for '+role,async t=>{
    const {call,staff,permissions,db}=staffFixture(t)
    assert.equal((await call('login',credentials)).state.mustChangePassword,undefined)
    const id=(await staff('create',{...newStaff,role})).users[0].id
    const flag=()=>db.prepare('SELECT must_change_password AS n FROM users WHERE id=?').get(id).n
    assert.equal(flag(),1)
    await call('logout')
    const initial={username:profile.username,password:staffPassword}
    assert.equal((await call('login',initial)).state.mustChangePassword,true)
    assert.deepEqual((await call('getPermissions')).permissions,[])
    assert.throws(()=>permissions.requirePermission('sales.create'),/FORBIDDEN/)
    assert.deepEqual(await staff('list'),denied)
    await call('lock')
    assert.equal((await call('unlock',staffPassword)).state.mustChangePassword,true)
    assert.deepEqual((await call('getPermissions')).permissions,[])
    await call('logout')
    assert.equal((await call('login',initial)).state.mustChangePassword,true)
    const request={currentPassword:staffPassword,newPassword:replacement}
    assert.equal((await call('changePassword',{...request,currentPassword:'wrong'})).code,'INVALID_CREDENTIALS')
    assert.deepEqual(await call('changePassword',{...request,newPassword:staffPassword}),invalid)
    assert.equal(flag(),1)
    assert.deepEqual(await call('changePassword',request),out)
    assert.equal(flag(),0)
    assert.equal((await call('login',initial)).code,'INVALID_CREDENTIALS')
    assert.equal((await call('login',{...initial,password:replacement})).state.mustChangePassword,undefined)
    assert.ok(permissions.can('sales.create'))
    await call('logout')
    await call('login',credentials)
    assert.equal((await staff('list')).users[0].mustChangePassword,false)
    const reset='Another private temporary phrase 239'
    assert.equal((await staff('resetPassword',{id,password:reset})).users[0].mustChangePassword,true)
    await call('logout')
    assert.equal((await call('login',{...initial,password:reset})).state.mustChangePassword,true)
    assert.deepEqual((await call('getPermissions')).permissions,[])
    assert.deepEqual(await call('changePassword',{currentPassword:reset,newPassword:staffPassword}),out)
    assert.equal(flag(),0)
  })
}

test('failure to save a mandatory change preserves the previous hash and restriction',async t=>{
  const {call,staff,db}=staffFixture(t)
  const select=()=>db.prepare('SELECT password_hash,must_change_password FROM users WHERE id=2').get()
  await call('login',credentials)
  await staff('create',newStaff)
  await call('logout')
  const before=select()
  await call('login',{username:profile.username,password:staffPassword})
  db.exec("CREATE TRIGGER stop_change BEFORE UPDATE OF password_hash ON users BEGIN SELECT RAISE(ABORT,'test'); END")
  assert.equal((await call('changePassword',{currentPassword:staffPassword,newPassword:replacement})).code,'AUTH_FAILED')
  assert.deepEqual(select(),before)
  assert.deepEqual((await call('getPermissions')).permissions,[])
})

function audited(t,edition='pro'){
  const f=fixture(t,edition)
  return {...f, read:(...args)=>channels.get('aura:audit:list')(f.event,...args),
    staff:(cmd,input)=>channels.get(staffChannels[cmd])(f.event,input),
    rows:()=>f.db.prepare('SELECT * FROM security_audit ORDER BY id').all()}
}
test('audit captures login, failed credentials, lock, unlock and logout without raw input',async t=>{
  const {call,read,rows,auth}=audited(t)
  assert.deepEqual(await read({}),denied)
  await call('login',{username:'secret typed in the wrong field',password:'wrong'})
  await call('login',{...credentials,password:'wrong'})
  await call('login',credentials)
  await call('lock')
  assert.deepEqual(await read({}),denied)
  await call('unlock','not the password')
  await call('unlock',password)
  auth.systemLock()
  await call('unlock',password)
  await call('logout')
  assert.deepEqual(rows().map(e=>[e.action,e.outcome]),[
    ['login','failure'],['login','failure'],['login','success'],['lockManual','success'],
    ['unlock','failure'],['unlock','success'],['lockSystem','success'],['unlock','success'],['logout','success']
  ])
  assert.equal(rows()[0].target_name,null)
  assert.equal(rows()[1].target_name,'owner')
  for(const secret of [password,hash,'wrong','not the password','secret typed']) assert.ok(!JSON.stringify(rows()).includes(secret))
})

test('audit lists only for Pro admins, uses stable cursors, validates filters and protects rows',async t=>{
  const {db,call,read,frame}=audited(t)
  await call('login',credentials)
  for(let i=0;i<30;i++) db.exec("INSERT INTO security_audit(action,outcome,actor_name) VALUES ('unlock','failure','عمر')")
  const first=await read({})
  assert.equal(first.rows.length,25)
  assert.equal(first.more,true)
  const next=await read({before:first.rows.at(-1).id})
  assert.equal(next.rows.length,6)
  assert.equal(next.more,false)
  assert.equal(new Set([...first.rows,...next.rows].map(r=>r.id)).size,31)
  assert.equal((await read({action:'login',outcome:'success',search:'OWNER'})).rows.length,1)
  assert.equal((await read({search:'عمر'})).rows.length,25)
  assert.equal((await read({search:'%'})).rows.length,0)
  for (const bad of [null,[],{limit:999},{action:'fake'},{outcome:'none'},{before:-5},{search:'x'.repeat(101)}]){
    assert.deepEqual(await read(bad),{ok:false,code:'INVALID'})
  }
  assert.throws(()=>db.exec('DELETE FROM security_audit'))
  assert.throws(()=>db.exec("UPDATE security_audit SET action='edit'"))
  frame.detached=true
  assert.deepEqual(await read({}),denied)
})
for(const [edition,role] of [['standard','admin'],['pro','cashier'],['pro','manager']]){
  test('audit reader denied to '+edition+' '+role,async t=>{
    const {db,call,read}=audited(t,edition)
    db.prepare('UPDATE users SET role_id=(SELECT id FROM roles WHERE code=?)').run(role)
    assert.equal((await call('login',credentials)).ok,true)
    assert.deepEqual(await read({}),denied)
  })
}
test('audit stores staff lifecycle and self-service password updates without hashes',async t=>{
  const {call,staff,rows,read}=audited(t)
  await call('login',credentials)
  const id=(await staff('create',newStaff)).users[0].id
  await staff('edit',{...profile,id,role:'manager'})
  await staff('setActive',{id,active:false})
  await staff('setActive',{id,active:true})
  await staff('resetPassword',{id,password:replacement})
  await call('changePassword',{...change,currentPassword:'wrong'})
  await call('changePassword',change)
  assert.deepEqual(await read({}),denied)
  const log=rows()
  assert.deepEqual(log.map(e=>e.action),['login','create','edit','deactivate','activate','reset','password','password','ended'])
  assert.equal(log[6].outcome,'failure')
  assert.equal(log[7].outcome,'success')
  assert.equal(log[2].old_role,'cashier')
  assert.equal(log[2].new_role,'manager')
  assert.ok(log.slice(1,6).every(e=>e.actor_name==='owner' && e.target_id===id && e.target_name==='nora'))
  for(const secret of [password,staffPassword,replacement,'scrypt$']) assert.ok(!JSON.stringify(log).includes(secret))
})
test('audit write failure rolls back staff and password updates without preventing logout',async t=>{
  const {call,staff,db}=audited(t)
  await call('login',credentials)
  db.exec("CREATE TRIGGER audit_failure BEFORE INSERT ON security_audit WHEN NEW.action IN ('create','password') BEGIN SELECT RAISE(ABORT,'test'); END")
  assert.equal((await staff('create',newStaff)).code,'FAILED')
  assert.equal(db.prepare('SELECT count(*) n FROM users').get().n,1)
  assert.equal((await call('changePassword',change)).code,'AUTH_FAILED')
  assert.equal(db.prepare('SELECT password_hash FROM users').get().password_hash,hash)
  assert.equal(db.isTransaction,false)
  assert.deepEqual(await call('logout'),out)
})

for (const op of ['login','unlock']) {
  test(op+' requires the original trusted frame at verification completion',async t=>{
    const {call,auth,db,frame,sent}=fixture(t)
    if(op==='unlock'){
      await call('login',credentials)
      await call('lock')
    }
    const before=sent.length
    const pending=call(op,op==='login'?credentials:password)
    frame.detached=true
    assert.deepEqual(await pending,denied)
    assert.equal((await auth.getSession()).state.status,op==='login'?'signedOut':'locked')
    assert.equal(sent.length,before)
    if(op==='login') assert.equal(db.prepare('SELECT last_login_at FROM users').get().last_login_at,null)
  })
}
