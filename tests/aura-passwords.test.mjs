import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { hashPassword, verifyPassword } from '../src/main/services/passwordService.ts'

const sample = ' Test phrase for Aura 42! '
test('English password verifies and whitespace is significant', async () => {
  const hash = await hashPassword(sample)
  assert.equal(await verifyPassword(sample, hash), true)
  assert.equal(await verifyPassword(sample.trim(), hash), false)
  assert.equal(await verifyPassword('wrong password', hash), false)
})
test('Arabic and emoji survive SQLite TEXT storage', async () => {
  const db = new DatabaseSync(':memory:')
  try {
    const password = 'تجربة كلمة المرور 🛍️ ٢٥'
    db.exec('CREATE TABLE users (password_hash TEXT NOT NULL) STRICT')
    db.prepare('INSERT INTO users VALUES (?)').run(await hashPassword(password))
    const row = db.prepare('SELECT password_hash FROM users').get()
    assert.equal(await verifyPassword(password, row.password_hash), true)
  } finally {
    db.close()
  }
})
test('fresh random salt on every call', async () => {
  const first = await hashPassword(sample)
  const second = await hashPassword(sample)
  assert.notEqual(first.split('$')[5], second.split('$')[5])
})
test('invalid password input is rejected', async () => {
  for (const value of ['', null, '\ud800', 'ع'.repeat(513)]) {
    await assert.rejects(hashPassword(value), /INVALID_PASSWORD_INPUT/)
    assert.equal(await verifyPassword(value, ''), false)
  }
})
test('malformed, altered and unsupported records fail closed', async () => {
  const h = await hashPassword(sample)
  for (const record of [null, '', h.slice(1), h+'\n', h.replace('32768','65536'),
    h.replace('v1','v2'), h.slice(0,-1)+'z', h.slice(0,-1)+(h.endsWith('0')?'1':'0')]) {
    assert.equal(await verifyPassword(sample, record), false)
  }
})
