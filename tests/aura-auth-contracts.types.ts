import type { AuthBridge, AuthResult, AuthSession, AuthenticatedUser, LoginCredentials, UserRole } from '../src/shared/auth'

declare const bridge: AuthBridge
declare const input: LoginCredentials
declare const user: AuthenticatedUser
declare const state: AuthSession
const role: UserRole = 'cashier'
// @ts-expect-error Unknown role
const invalid: UserRole = 'owner'
// @ts-expect-error Credentials require a password
bridge.login({ username: 'test' })
// @ts-expect-error A renderer cannot modify readonly public roles
user.role = 'admin'
// @ts-expect-error The hash is private
user.passwordHash
// @ts-expect-error The session exposes no token
state.token
// @ts-expect-error A throttle response needs its retry delay
const bad: AuthResult = { ok:false, code:'THROTTLED' }
const good: AuthResult = {ok:false,code:'THROTTLED',retryAfterSeconds:30}
async function check() {
  const result = await bridge.login(input)
  if (result.ok) result.state.user.id
  else if (result.code === 'THROTTLED') result.retryAfterSeconds.toFixed()
  const locked = await bridge.lock()
  if (locked.ok) {
    locked.state.username
    // @ts-expect-error Locked sessions do not grant access
    locked.state.user
  }
  const out = await bridge.logout()
  if (out.ok) {
    // @ts-expect-error Signed out has no user
    out.state.user
  }
  const stop = bridge.onSessionChanged(s => {
    if (s.status === 'authenticated') s.user.role
  })
  stop()
}
