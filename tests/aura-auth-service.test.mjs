import { securityAuditMigration } from '../src/main/database/migrations/015-security-audit.ts'
import { staffPasswordMigration } from '../src/main/database/migrations/014-staff-password-change.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { rolesUsersMigration } from '../src/main/database/migrations/002-roles-users.ts'
import { defaultRolesMigration } from '../src/main/database/migrations/009-default-roles.ts'
import { hashPassword } from '../src/main/services/passwordService.ts'
import { createAuthService } from '../src/main/services/authService.ts'

const password = '  مثال password 1234  '
const credentials = { username: ' ADMIN ', password }
const hash = await hashPassword(password)
const denied = { ok:false, code:'INVALID_CREDENTIALS' }
const expired = { ok:false, code:'SESSION_EXPIRED' }
const out = { ok:true, state:{status:'signedOut'} }

function fixture(t) {
  const db = new DatabaseSync(':memory:')
  db.exec(rolesUsersMigration.sql)
  db.exec(staffPasswordMigration.sql)
  db.exec(securityAuditMigration.sql)
  db.exec(defaultRolesMigration.sql)
  db.prepare(`INSERT INTO users (role_id,username,display_name,password_hash)
    SELECT id,code,'محمد',? FROM roles`).run(hash)
  const auth = createAuthService(db)
  const events = []
  auth.onSessionChanged(state=>events.push(state))
  const last = () => db.prepare("SELECT last_login_at FROM users WHERE username='admin'").get().last_login_at
  t.after(()=>{ auth.dispose(); if(db.isOpen)db.close() })
  return {auth,db,events,last}
}

for (const role of ['admin','manager','cashier']) {
  test('login and logout for '+role, async t=>{
    const {auth,events,db}=fixture(t)
    assert.deepEqual(await auth.getSession(),out)
    const result=await auth.login({username:' '+role.toUpperCase()+' ',password})
    assert.equal(result.ok,true)
    assert.equal(result.state.user.role,role)
    assert.deepEqual(Object.keys(result.state.user).sort(),['displayName','id','role','username'])
    assert.deepEqual(await auth.getSession(),result)
    assert.equal(db.prepare('SELECT count(last_login_at) AS n FROM users').get().n,1)
    assert.deepEqual(await auth.logout(),out)
    assert.deepEqual(events.map(s=>s.status),['authenticated','signedOut'])
    assert.equal(JSON.stringify(events).includes(hash),false)
  })
}

test('unknown, disabled and incorrect password give same failure',async t=>{
  const {auth,db,last}=fixture(t)
  assert.deepEqual(await auth.login({username:'missing',password}),denied)
  assert.deepEqual(await auth.login({...credentials,password:password.trim()}),denied)
  db.exec('UPDATE users SET is_active=0')
  assert.deepEqual(await auth.login(credentials),denied)
  assert.equal(last(),null)
})

test('reject malformed credentials and extra properties',async t=>{
  const {auth}=fixture(t)
  for(const input of [null,{},[],{username:'a',password:''},{...credentials,role:'admin'},
    {...credentials,username:'a\0'},{...credentials,password:'س'.repeat(600)},
    {...credentials,username:' '.repeat(3)}, {...credentials,password:'\udfff'}]){
    assert.deepEqual(await auth.login(input),{ok:false,code:'INVALID_INPUT'})
  }
  assert.deepEqual(await auth.unlock({password}),{ok:false,code:'INVALID_INPUT'})
  assert.deepEqual(await auth.unlock(password),expired)
})

test('manual unlock preserves login timestamp and absolute expiry',async t=>{
  const {auth,db}=fixture(t)
  const start=await auth.login(credentials)
  assert.equal((await auth.lock()).state.reason,'manual')
  db.exec("CREATE TRIGGER no_login BEFORE UPDATE OF last_login_at ON users BEGIN SELECT RAISE(ABORT,'no'); END")
  assert.deepEqual(await auth.login({username:'cashier',password}),{ok:false,code:'FORBIDDEN'})
  assert.deepEqual(await auth.unlock('wrong'),denied)
  const result=await auth.unlock(password)
  assert.equal(result.state.user.username,'admin')
  assert.equal(result.state.expiresAt,start.state.expiresAt)
  auth.systemLock()
  assert.equal((await auth.getSession()).state.reason,'system')
})

test('busy guard prevents overlapping verification',async t=>{
  const {auth}=fixture(t)
  const pending=auth.login(credentials)
  assert.deepEqual(await auth.login(credentials),{ok:false,code:'BUSY'})
  assert.equal((await pending).ok,true)
})

test('shared throttle survives logout',async t=>{
  const {auth}=fixture(t)
  await auth.login(credentials)
  await auth.lock()
  for(let i=0;i<4;i++) assert.deepEqual(await auth.unlock('wrong'),denied)
  await auth.logout()
  assert.deepEqual(await auth.login({...credentials,password:'wrong'}),
    {ok:false,code:'THROTTLED',retryAfterSeconds:30})
  assert.equal((await auth.login(credentials)).code,'THROTTLED')
})

for(const action of ['logout','invalidate','dispose','systemLock','lock']) {
  test(action+' cancels pending login before timestamp update',async t=>{
    const {auth,last,events}=fixture(t)
    const pending=auth.login(credentials)
    await auth[action]()
    assert.deepEqual(await pending,expired)
    assert.equal(last(),null)
    assert.equal(events.some(s=>s.status==='authenticated'),false)
  })
}
test('role change during verification rejects stale credentials',async t=>{
  const {auth,db,last}=fixture(t)
  const pending=auth.login(credentials)
  db.exec("UPDATE users SET role_id=(SELECT id FROM roles WHERE code='manager') WHERE username='admin'")
  assert.deepEqual(await pending,expired)
  assert.equal(last(),null)
})
test('account disabled during a session signs out',async t=>{
  const {auth,db}=fixture(t)
  await auth.login(credentials)
  db.exec('UPDATE users SET is_active=0')
  assert.deepEqual(await auth.getSession(),out)
})
test('logout during unlock cannot resurrect the session',async t=>{
  const {auth}=fixture(t)
  await auth.login(credentials)
  await auth.lock()
  const pending=auth.unlock(password)
  await auth.logout()
  assert.deepEqual(await pending,expired)
  assert.deepEqual(await auth.getSession(),out)
})
test('timestamp errors leak no details or transient sessions',async t=>{
  const {auth,db,events,last}=fixture(t)
  db.exec("CREATE TRIGGER fail BEFORE UPDATE OF last_login_at ON users BEGIN SELECT RAISE(ABORT,'secret'); END")
  assert.deepEqual(await auth.login(credentials),{ok:false,code:'AUTH_FAILED'})
  assert.equal(events.length,0)
  assert.equal(last(),null)
  assert.deepEqual(await auth.getSession(),out)
})
test('zero changed rows prevents authentication',async t=>{
  const {auth,db,events}=fixture(t)
  db.exec('CREATE TRIGGER skip BEFORE UPDATE OF last_login_at ON users BEGIN SELECT RAISE(IGNORE); END')
  assert.deepEqual(await auth.login(credentials),expired)
  assert.equal(events.length,0)
})
