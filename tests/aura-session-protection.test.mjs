import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { installSessionProtection } from '../src/main/services/sessionProtection.ts'
import { createSessionManager } from '../src/main/services/sessionManager.ts'

const idle = 30 * 60_000
function fixture(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1700000000000 })
  const power = new EventEmitter()
  const win = new EventEmitter()
  const owner = win.webContents = new EventEmitter()
  win.isFocused = owner.isFocused = () => true
  win.isDestroyed = owner.isDestroyed = () => false
  const record = { user: { id: 1, username: 'owner', displayName: 'Owner', role: 'admin' }, passwordHash: 'fixture' }
  const manager = createSessionManager({ findActiveById: () => record }, Date.now)
  let backup = true
  const detach = installSessionProtection(win, power, {
    activity: manager.activity,
    lock: () => manager.lock(),
    systemLock: () => manager.lock('system'),
    onSessionChanged: manager.subscribe
  }, () => { backup = false })
  t.after(() => { detach(); manager.dispose() })
  const login = () => manager.acceptVerified(manager.beginAttempt(), record)
  return { manager, record, win, owner, power, login, detach,
    tick: ms => t.mock.timers.tick(ms), backup: () => backup, grant: () => { backup = true } }
}

for (const [channel, input] of [
  ['before-input-event', { type: 'keyDown', code: 'KeyP' }],
  ['before-mouse-event', { type: 'mouseDown' }],
  ['before-mouse-event', { type: 'mouseWheel' }],
  ['before-mouse-event', { type: 'mouseMove', movementX: -1 }]
]) {
  test(input.type + ' in the focused app restarts the idle clock', t => {
    const f = fixture(t)
    f.login()
    f.tick(idle - 1)
    f.owner.emit(channel, {}, input)
    f.tick(idle - 1)
    assert.equal(f.manager.getState().status, 'authenticated')
    f.grant()
    f.tick(1)
    assert.equal(f.manager.getState().reason, 'inactivity')
    assert.equal(f.backup(), false)
  })
}

test('repeated keys, stationary mouse and background input do not prevent locking', t => {
  const f = fixture(t)
  f.login()
  f.tick(idle - 1)
  f.owner.emit('before-input-event', {}, { type: 'keyDown', isAutoRepeat: true })
  f.owner.emit('before-mouse-event', {}, { type: 'mouseMove', movementX: 0, movementY: 0 })
  f.win.isFocused = () => false
  f.owner.emit('before-mouse-event', {}, { type: 'mouseDown' })
  f.owner.emit('before-input-event', {}, { type: 'keyDown' })
  f.tick(1)
  assert.equal(f.manager.getState().reason, 'inactivity')
})

test('Ctrl+Shift+L locks even with a non-Latin keyboard layout', t => {
  const f = fixture(t)
  f.login()
  let prevented = false
  f.owner.emit('before-input-event', { preventDefault() { prevented = true } },
    { type: 'keyDown', code: 'KeyL', key: 'م', control: true, shift: true })
  assert.equal(prevented, true)
  assert.equal(f.manager.getState().reason, 'manual')
})

for (const event of ['lock-screen', 'suspend', 'resume', 'unlock-screen']) {
  test(event + ' protects the session and cancels outstanding verification', t => {
    const f = fixture(t)
    const attempt = f.manager.beginAttempt()
    f.power.emit(event)
    assert.equal(f.backup(), false)
    assert.equal(f.manager.acceptVerified(attempt, f.record), null)
    const original = f.login()
    f.grant()
    f.power.emit(event)
    assert.equal(f.backup(), false)
    assert.equal(f.manager.getState().reason, 'system')
    const unlock = f.manager.beginAttempt()
    f.power.emit('unlock-screen')
    f.owner.emit('before-mouse-event', {}, { type: 'mouseDown' })
    assert.equal(f.manager.acceptVerified(unlock, f.record), null)
    assert.equal(f.manager.getState().status, 'locked')
    assert.equal(f.login().expiresAt, original.expiresAt)
    f.grant()
    f.manager.logout()
    assert.equal(f.backup(), false)
  })
}

test('closing or destroying the window releases input, power and session listeners', t => {
  const f = fixture(t)
  f.login()
  f.grant()
  f.owner.emit('destroyed')
  f.win.emit('closed')
  f.detach()
  assert.deepEqual(f.power.eventNames(), [])
  assert.deepEqual(f.owner.eventNames(), [])
  f.manager.logout()
  assert.equal(f.backup(), true)
})
