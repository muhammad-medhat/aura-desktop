import { staffPasswordMigration } from '../src/main/database/migrations/014-staff-password-change.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { rolesUsersMigration } from '../src/main/database/migrations/002-roles-users.ts'
import { defaultRolesMigration } from '../src/main/database/migrations/009-default-roles.ts'
import { createAuthRepository } from '../src/main/database/authRepository.ts'
import { createSessionManager } from '../src/main/services/sessionManager.ts'

const idle = 30 * 60000
const life = 12 * 3600000
const out = { status: 'signedOut' }

function fixture(t) {
  t.mock.timers.enable({apis:['Date','setTimeout'], now: 1700000000000})
  let time = 0
  const db = new DatabaseSync(':memory:')
  db.exec(rolesUsersMigration.sql)
  db.exec(staffPasswordMigration.sql)
  db.exec(defaultRolesMigration.sql)
  db.exec(`INSERT INTO users(role_id,username,display_name,password_hash)
    SELECT id,code,'محمد','private' FROM roles`)
  const accounts = createAuthRepository(db)
  const manager = createSessionManager(accounts, () => time)
  t.after(() => { manager.dispose(); if (db.isOpen) db.close() })
  const record = accounts.findActiveByUsername('admin')
  const login = () => manager.acceptVerified(manager.beginAttempt(),record)
  const advance = ms => { time += ms; t.mock.timers.tick(ms) }
  const events = []
  manager.subscribe(s => events.push(s))
  return { manager, db, accounts, record, login, advance, events, jump: ms => { time += ms } }
}

test('fresh manager is signed out, activity never signs in',t=>{
  const {manager:m} = fixture(t)
  m.activity()
  assert.deepEqual(m.getState(),out)
})

test('public state is immutable and excludes credentials',t=>{
  const {login,record,manager:m} = fixture(t)
  const session = login()
  assert.deepEqual(session,{status:'authenticated', user:record.user,
    authenticatedAt:Date.now(), expiresAt:Date.now()+life})
  assert.notEqual(session.user,record.user)
  assert.throws(()=>{session.user.role='cashier'},TypeError)
  assert.throws(()=>{session.expiresAt=0},TypeError)
  assert.equal(m.getState().user.role,'admin')
  assert.equal(login(),null)
})

test('automatic timer publishes a lock at exactly 30 minutes without polling',t=>{
  const {login,advance,events}=fixture(t)
  login()
  advance(idle-1)
  assert.equal(events.length,1)
  advance(1)
  assert.deepEqual(events.at(-1),{status:'locked',username:'admin',reason:'inactivity'})
})

test('activity extends idle time, reading the session does not',t=>{
  const {manager:m,login,advance}=fixture(t)
  login()
  advance(60000)
  m.activity()
  advance(idle-1)
  assert.equal(m.getState().status,'authenticated')
  advance(1)
  assert.equal(m.getState().status,'locked')
  m.activity()
  assert.equal(m.getState().status,'locked')
})

test('late activity cannot revive an overdue session before timer fires',t=>{
  const {manager:m,login,jump}=fixture(t)
  login()
  jump(idle)
  m.activity()
  assert.equal(m.getState().reason,'inactivity')
})

test('wall clock forward jump also expires the session',t=>{
  const {manager:m,login}=fixture(t)
  login()
  t.mock.timers.setTime(Date.now()+life)
  assert.deepEqual(m.getState(),out)
})

test('manual lock restricts unlock to the same account without extending lifetime',t=>{
  const {manager:m,login,advance,accounts}=fixture(t)
  const first=login()
  m.lock()
  assert.deepEqual(m.getState(),{status:'locked',username:'admin',reason:'manual'})
  assert.equal(m.acceptVerified(m.beginAttempt(),accounts.findActiveByUsername('manager')),null)
  advance(20000)
  assert.equal(login().expiresAt,first.expiresAt)
})

test('locked sessions expire automatically',t=>{
  const {manager:m,login,advance,events}=fixture(t)
  login()
  m.lock('system')
  assert.equal(m.getState().reason,'system')
  advance(life)
  assert.deepEqual(events.at(-1),out)
})

test('activity cannot postpone absolute expiration',t=>{
  const {manager:m,login,advance,events}=fixture(t)
  login()
  for(let i=0;i<48;i++){advance(idle/2);m.activity()}
  assert.deepEqual(events.at(-1),out)
  assert.equal(events.length,2)
})

for (const action of ['logout','invalidate','lock','dispose']) {
  test(action+' rejects pending verification',t=>{
    const {manager:m,record}=fixture(t)
    const ticket=m.beginAttempt()
    m[action]()
    assert.equal(m.acceptVerified(ticket,record),null)
    assert.deepEqual(m.getState(),out)
  })
}
test('logout while locked cancels pending unlock and timers',t=>{
  const {manager:m,record,login,advance,events}=fixture(t)
  login()
  m.lock()
  const ticket=m.beginAttempt()
  m.logout()
  advance(life)
  assert.equal(m.acceptVerified(ticket,record),null)
  assert.deepEqual(events.map(s=>s.status),['authenticated','locked','signedOut'])
})

test('new attempts invalidate earlier tickets',t=>{
  const {manager:m,record}=fixture(t)
  const old=m.beginAttempt()
  const current=m.beginAttempt()
  assert.equal(m.acceptVerified(old,record),null)
  assert.equal(m.acceptVerified(current,record).status,'authenticated')
})

for (const change of ['is_active=0',"password_hash='changed'","username='new'",
  "role_id=(SELECT id FROM roles WHERE code='manager')","display_name='new'"]) {
  test('account invalidation on '+change,t=>{
    const {manager:m,db,login}=fixture(t)
    login()
    db.exec("UPDATE users SET "+change+" WHERE username='admin'")
    assert.deepEqual(m.getState(),out)
  })
}

test('deletion during unlock rejects the result',t=>{
  const {manager:m,db,login,record}=fixture(t)
  login()
  m.lock()
  const ticket=m.beginAttempt()
  db.exec('DELETE FROM users')
  assert.equal(m.acceptVerified(ticket,record),null)
  assert.deepEqual(m.getState(),out)
})
test('database errors revoke access and propagate',t=>{
  const {manager:m,login,db}=fixture(t)
  login()
  db.close()
  assert.throws(()=>m.getState())
  assert.deepEqual(m.getState(),out)
})
test('unsubscribe and disposal release listeners and timers',t=>{
  const {manager:m,login,advance,events}=fixture(t)
  const off=m.subscribe(()=>assert.fail('unexpected event'))
  off()
  login()
  m.dispose()
  advance(life)
  assert.equal(events.length,1)
  assert.deepEqual(m.getState(),out)
  assert.equal(login(),null)
})
