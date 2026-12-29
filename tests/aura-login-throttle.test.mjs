import test from 'node:test'
import assert from 'node:assert/strict'
import { createLoginThrottle } from '../src/main/services/loginThrottle.ts'

const invalid = { ok: false, code: 'INVALID_CREDENTIALS' }
const success = { ok: true, state: {
  status: 'authenticated', authenticatedAt: 1000, expiresAt: 61000,
  user: { id: 1, username: 'owner', displayName: 'Owner', role: 'admin' }
} }
const blocked = retryAfterSeconds => ({ ok: false, code: 'THROTTLED', retryAfterSeconds })

function fixture() {
  let time = 0
  const throttle = createLoginThrottle(() => time)
  return {
    ...throttle,
    advance: ms => { time += ms },
    fail: () => throttle.run(async () => invalid)
  }
}

async function four(t) {
  for (let i = 0; i < 4; i++) assert.deepEqual(await t.fail(), invalid)
}

test('first four failures pass through and fifth starts a 30-second cooldown', async () => {
  const t = fixture()
  assert.equal(t.retryAfterSeconds(), 0)
  await four(t)
  assert.equal(t.retryAfterSeconds(), 0)
  assert.deepEqual(await t.fail(), blocked(30))
  assert.equal(t.retryAfterSeconds(), 30)
})

test('blocked requests skip verification, round up and never extend the deadline', async () => {
  const t = fixture()
  await four(t)
  await t.fail()
  const never = async () => assert.fail('Verification ran during cooldown')
  t.advance(1)
  assert.deepEqual(await t.run(never), blocked(30))
  t.advance(999)
  assert.deepEqual(await t.run(never), blocked(29))
  t.advance(28999)
  assert.deepEqual(await t.run(never), blocked(1))
  t.advance(1)
  assert.deepEqual(await t.run(async () => success), success)
})

test('expiry automatically restores the full failure budget', async () => {
  const t = fixture()
  for (let cycle = 0; cycle < 2; cycle++) {
    await four(t)
    assert.deepEqual(await t.fail(), blocked(30))
    t.advance(30000)
  }
})

test('success clears a partial failure count', async () => {
  const t = fixture()
  await four(t)
  assert.deepEqual(await t.run(async () => success), success)
  await four(t)
})

test('partial failures expire after five minutes without credential failures', async () => {
  const t = fixture()
  await four(t)
  t.advance(300000)
  await four(t)
})

test('each credential failure refreshes the five-minute window', async () => {
  const t = fixture()
  for (let i = 0; i < 4; i++) {
    assert.deepEqual(await t.fail(), invalid)
    t.advance(299999)
  }
  assert.deepEqual(await t.fail(), blocked(30))
})

test('other errors neither consume attempts nor clear prior failures', async () => {
  const t = fixture()
  await four(t)
  for (const code of ['INVALID_INPUT','AUTH_FAILED','BUSY','FORBIDDEN','SESSION_EXPIRED']) {
    assert.deepEqual(await t.run(async () => ({ ok: false, code })), { ok: false, code })
  }
  assert.deepEqual(await t.fail(), blocked(30))
})

test('overlapping requests cannot run a second verifier', async () => {
  const t = fixture()
  await four(t)
  let finish
  const pending = t.run(() => new Promise(resolve => { finish = resolve }))
  assert.deepEqual(await t.run(async () => assert.fail('ran twice')), { ok:false, code:'BUSY' })
  finish(invalid)
  assert.deepEqual(await pending, blocked(30))
})

test('verifier exceptions propagate and release the busy flag', async () => {
  const t = fixture()
  await four(t)
  await assert.rejects(t.run(async () => { throw Error('storage error') }), /storage error/)
  assert.deepEqual(await t.fail(), blocked(30))
})

test('cooldown starts when verification finishes', async () => {
  const t = fixture()
  await four(t)
  await t.run(async () => { t.advance(5000); return invalid })
  assert.equal(t.retryAfterSeconds(), 30)
})

test('shared login and unlock calls use the same budget', async () => {
  const t = fixture()
  await four(t)
  const unlock = () => t.run(async () => invalid)
  assert.deepEqual(await unlock(), blocked(30))
  assert.deepEqual(await t.run(async () => success), blocked(30))
})
